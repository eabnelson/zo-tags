import { expect, test } from "bun:test";
import { unzipSync, strFromU8 } from "fflate";
import { getMeta, openStore, setMeta } from "../src/store.js";
import { publish } from "../src/publish.js";

test("publication builds a bound Function and resumes after a route publish failure", async () => {
  const db = openStore(":memory:"),
    calls = [],
    binding = { workspace_id: "wsp_Test", machine_id: "res_Test" };
  let source,
    fail = true,
    occupied = false,
    route = {
      id: "route",
      revision: 1,
      state: "draft",
      access: "authenticated",
      target: { deployment_id: "deploy" },
    };
  const upload = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      source = unzipSync(new Uint8Array(await req.arrayBuffer()));
      return new Response();
    },
  });
  const api = {
    async call(action, input) {
      calls.push({ action, input });
      switch (action) {
        case "zo.machine.get":
          expect(input).toEqual({ machine_id: binding.machine_id });
          return { display_name: 'Studio "$&" Mac' };
        case "zo.function.create":
          return { id: "fn" };
        case "zo.grant.create_own":
        case "zo.function.complete_source":
        case "zo.function.publish_contract":
          return {};
        case "zo.function.upload_source":
          return {
            source_id: "src",
            upload_url: upload.url.href,
            upload_method: "PUT",
            upload_headers: {},
          };
        case "zo.function.build":
          return { build_id: "build" };
        case "zo.function.deploy":
          return { deployment_id: "deploy" };
        case "zo.function.get":
          return {
            builds: [{ id: "build", status: "succeeded" }],
            deployments: [{ id: "deploy", status: "ready" }],
          };
        case "zo.website.create":
          if (occupied && input.slug === "zo-tags")
            throw Object.assign(Error("taken"), { code: "conflict" });
          return {
            id: input.slug,
            generated_hostname: input.slug + ".example",
          };
        case "zo.website.get":
          return { revision: 1, slug: input.website_id };
        case "zo.website_route.create":
        case "zo.website_route.get":
          return route;
        case "zo.website_route.publish":
          if (fail) {
            fail = false;
            throw Error("offline");
          }
          route = { ...route, state: "published" };
          return route;
        default:
          throw Error(action);
      }
    },
  };
  try {
    await expect(publish(db, api, binding)).rejects.toThrow("offline");
    expect(await publish(db, api, binding)).toBe("https://zo-tags.example");
    expect(calls.filter((x) => x.action === "zo.website.create")).toHaveLength(
      1,
    );
    expect(
      calls.find((x) => x.action === "zo.website.create").input,
    ).toMatchObject({
      slug: "zo-tags",
      display_name: "zo-tags",
      visibility: "protected",
      access: "authenticated",
    });
    expect(strFromU8(source["index.html"])).toContain(
      "url(data:font/woff2;base64,d09GMg",
    );
    expect(strFromU8(source["main.py"])).toContain('MACHINE = "res_Test"');
    expect(strFromU8(source["main.py"])).toContain(
      "MACHINE_NAME = " + JSON.stringify('Studio "$&" Mac'),
    );
    const page = strFromU8(source["index.html"]);
    expect(page).toContain("<title>Zo Tags</title>");
    expect(page).toContain('property="og:image" content="https://');
    const icons = [
      ...page.matchAll(/(?:href|src)="(data:image\/svg\+xml;base64,[^"]+)"/g),
    ];
    expect(icons).toHaveLength(2);
    expect(icons[0][1]).toBe(icons[1][1]);
    expect(
      calls.find((x) => x.action === "zo.grant.create_own").input.scope,
    ).toEqual({ type: "machine", id: "res_Test" });
    // A second installation must leave the holder of the short slug alone.
    const checkpoint = getMeta(db, "publication");
    setMeta(db, "publication", {
      ...checkpoint,
      siteId: null,
      routeId: null,
      slug: null,
    });
    occupied = true;
    expect(await publish(db, api, binding)).toBe(
      "https://zo-tags-test.example",
    );
    // When the short slug becomes available, both the new address and the old bookmark serve the app.
    occupied = false;
    calls.length = 0;
    expect(await publish(db, api, binding)).toBe("https://zo-tags.example");
    expect(
      calls
        .filter((x) => x.action === "zo.website_route.create")
        .map((x) => x.input.website_id),
    ).toEqual(["zo-tags"]);
    expect(
      calls
        .filter((x) => x.action === "zo.website_route.get")
        .map((x) => x.input.website_id),
    ).toEqual(["zo-tags-test"]);
  } finally {
    upload.stop(true);
    db.close();
  }
});
