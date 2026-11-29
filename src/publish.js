import { createHash } from "node:crypto";
import { zipSync, strToU8 } from "fflate";
import main from "../site/main.py" with { type: "text" };
import page from "../site/index.html" with { type: "text" };
import { getMeta, setMeta } from "./store.js";

const requirements = {
  runtime: "python3.12",
  cpu: 1,
  memory_mb: 512,
  timeout_seconds: 45,
  min_instances: 0,
  max_instances: 2,
  concurrency: 1,
};
async function wait(api, id, collection, target, ready, reset) {
  for (let i = 0; i < 180; i++) {
    const result = await api.call("zo.function.get", { function_id: id });
    const item = result[collection].find((x) => x.id === target);
    if (item?.status === ready) return;
    if (["failed", "retiring", "retired", "cancelled"].includes(item?.status)) {
      reset();
      throw Error("Zo " + collection + " " + target + " is " + item.status);
    }
    await Bun.sleep(4000);
  }
  throw Error(
    "Zo is still processing " + target + ". Run setup again to resume.",
  );
}
export async function publish(db, api, binding) {
  const { workspace_id, machine_id } = binding;
  const state = getMeta(db, "publication", {});
  function save(changes) {
    Object.assign(state, changes);
    setMeta(db, "publication", state);
  }
  const source = main.replace('"__MACHINE_ID__"', JSON.stringify(machine_id));
  const digest = createHash("sha256")
    .update(source)
    .update("\0")
    .update(page)
    .digest("hex");
  if (!state.functionId) {
    const fn = await api.call("zo.function.create", {
      workspace_id,
      display_name: "Zo Tags · " + machine_id,
      visibility: "protected",
    });
    save({ functionId: fn.id });
  }
  const function_id = state.functionId;
  if (!state.grant) {
    await api.call("zo.grant.create_own", {
      assignee: { type: "function", id: function_id },
      scope: { type: "machine", id: machine_id },
      policy_ids: ["policy_zo_machines_use"],
    });
    save({ grant: true });
  }
  if (state.digest !== digest)
    save({ digest, sourceId: null, buildId: null, deploymentId: null });
  if (!state.sourceId) {
    const bytes = zipSync({
      "main.py": strToU8(source),
      "index.html": strToU8(page),
    });
    const info = await api.call("zo.function.upload_source", { function_id });
    const upload = await fetch(info.upload_url, {
      method: info.upload_method,
      headers: info.upload_headers,
      body: bytes,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    });
    if (!upload.ok)
      throw Error("Zo source upload failed: HTTP " + upload.status);
    await api.call("zo.function.complete_source", {
      function_id,
      source_id: info.source_id,
      size_bytes: bytes.length,
      digest: createHash("sha256").update(bytes).digest("hex"),
    });
    save({ sourceId: info.source_id });
  }
  if (!state.buildId) {
    await api.call("zo.function.publish_contract", {
      function_id,
      contract_version: 1,
      input_schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output_schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    });
    const build = await api.call("zo.function.build", {
      function_id,
      source_id: state.sourceId,
      requirements,
      build_config: {},
    });
    save({ buildId: build.build_id });
  }
  if (!state.deploymentId) {
    await wait(api, function_id, "builds", state.buildId, "succeeded", () =>
      save({ buildId: null }),
    );
    const deploy = await api.call("zo.function.deploy", {
      function_id,
      build_id: state.buildId,
      contract_version: 1,
      requirements,
      entrypoints: { http: { module: "main", callable: "app" } },
      http_enabled: true,
    });
    save({ deploymentId: deploy.deployment_id });
  }
  await wait(api, function_id, "deployments", state.deploymentId, "ready", () =>
    save({ deploymentId: null }),
  );
  if (!state.siteId) {
    const site = await api.call("zo.website.create", {
      workspace_id,
      slug: "zo-tags-" + machine_id.slice(4).toLowerCase(),
      display_name: "Zo Tags",
      visibility: "protected",
      access: "authenticated",
    });
    save({ siteId: site.id, hostname: site.generated_hostname });
  }
  const website_id = state.siteId;
  const target = {
    kind: "function",
    function_id,
    deployment_id: state.deploymentId,
  };
  let route;
  if (!state.routeId) {
    const site = await api.call("zo.website.get", { website_id });
    route = await api.call("zo.website_route.create", {
      website_id,
      expected_revision: site.revision,
      path: "/",
      access: "authenticated",
      target,
    });
    save({ routeId: route.id });
  } else {
    route = await api.call("zo.website_route.get", {
      website_id,
      route_id: state.routeId,
    });
    if (
      route.target.deployment_id !== state.deploymentId ||
      route.access !== "authenticated"
    )
      route = await api.call("zo.website_route.update", {
        website_id,
        route_id: route.id,
        expected_revision: route.revision,
        access: "authenticated",
        target,
      });
  }
  if (route.state !== "published")
    await api.call("zo.website_route.publish", {
      website_id,
      route_id: route.id,
      expected_revision: route.revision,
    });
  return "https://" + state.hostname;
}
