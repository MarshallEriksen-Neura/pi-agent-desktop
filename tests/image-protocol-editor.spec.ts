import assert from "node:assert/strict";
import test from "node:test";
import type { ImageProtocol } from "../src/lib/pi/image-generation";

test("preview catalog isolates edits, checks revisions and protects protocols already in use", async () => {
  const { createMockPiConfigurationPort } = await import("../src/lib/backend/mock/pi-configuration");
  const first = createMockPiConfigurationPort();
  const { imageCatalog } = first;
  assert.ok(imageCatalog);
  const protocol = {
    id: "custom-demo", label: "Example", path: "images/generations",
    body: { prompt: "$prompt" }, resultPath: "data.*.b64_json",
  };
  const created = await imageCatalog({ operation: "saveProtocol", protocol, expectedRevision: null });
  const revision = created.protocols[0].revision!;
  assert.ok(revision);
  assert.deepEqual((await createMockPiConfigurationPort().imageCatalog!({ operation: "catalog" })).protocols, []);
  await assert.rejects(imageCatalog({ operation: "saveProtocol", protocol, expectedRevision: null }), /conflict/);
  await first.writeSettings("models", JSON.stringify({
    providers: { fixture: { models: [{ id: "demo", type: "image", api: protocol.id }] } },
  }));
  await assert.rejects(imageCatalog({ operation: "removeProtocol", id: protocol.id, expectedRevision: revision }), /inUse/);
  await first.writeSettings("models", "{}");
  await imageCatalog({ operation: "removeProtocol", id: protocol.id, expectedRevision: revision });
  assert.deepEqual((await imageCatalog({ operation: "catalog" })).protocols, []);
  await assert.rejects(imageCatalog({ operation: "catalog" }, {
    kind: "ssh", profileId: "host", profileRevision: 1, hostAlias: "host",
    remoteCwd: "/project", launcherProtocolVersion: 1,
  }), /remoteUnavailable/);
});

test("the image protocol editor saves both templates, protects revisions and confirms removal", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, fireEvent, waitFor, cleanup }, React, { ImageProtocolEditor }] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/components/ImageProtocolEditor"),
  ]);
  const saved: [ImageProtocol, string | null][] = [];
  const removed: [string, string][] = [];
  const selected: string[] = [];
  let closed = 0;
  let rejection = "";
  const open = (protocol: ImageProtocol | null) => {
    const view = render(React.createElement(ImageProtocolEditor, {
      protocol,
      saveProtocol: async (item, revision) => {
        saved.push([item, revision]);
        if (rejection) throw Error(rejection);
      },
      removeProtocol: async (id, revision) => {
        removed.push([id, revision]);
        if (rejection) throw Error(rejection);
      },
      onSelect: value => selected.push(value),
      onClose: () => { closed++; },
    }));
    return {
      view,
      click: (name: string) => fireEvent.click(view.getByRole("button", { name })),
      fill: (name: string, value: string) => fireEvent.change(view.getByLabelText(name), { target: { value } }),
    };
  };
  try {
    const create = open(null);
    await create.view.findByLabelText("Protocol name");
    create.fill("Protocol name", "Painting");
    create.fill("Protocol ID", "custom-paint");
    create.fill("Request path", "https://untrusted.invalid/images");
    create.click("Save protocol");
    assert.match((await create.view.findByRole("alert")).textContent ?? "", /relative path/);
    create.fill("Request path", "art/create");
    create.fill("Request body (JSON)", '["$prompt"]');
    create.click("Save protocol");
    assert.match((await create.view.findByRole("alert")).textContent ?? "", /JSON object/);
    create.fill("Request body (JSON)", '{"input":{"text":"$prompt"},"model":"$model"}');
    create.fill("Image field in the response", "output.*.png");
    create.click("Image editing");
    fireEvent.click(create.view.getByRole("switch", { name: "Allow reference images" }));
    create.fill("Request path", "art/edit");
    create.click("Save protocol");
    assert.match((await create.view.findByRole("alert")).textContent ?? "", /reference image variable/);
    assert.equal(saved.length, 0);
    create.fill("Request body (JSON)", '{"prompt":"$prompt","refs":"$images"}');
    create.click("Text to image");
    assert.equal((create.view.getByLabelText("Request path") as HTMLInputElement).value, "art/create");
    create.click("Save protocol");
    await waitFor(() => assert.equal(closed, 1));
    assert.deepEqual(selected, ["custom-paint"]);
    const expected = {
      id: "custom-paint", label: "Painting", path: "art/create", resultPath: "output.*.png",
      body: { input: { text: "$prompt" }, model: "$model" }, editPath: "art/edit",
      editBody: { prompt: "$prompt", refs: "$images" },
    };
    assert.deepEqual(saved, [[expected, null]]);
    create.view.unmount();

    const revision = "a".repeat(64);
    const edit = open({ ...expected, revision });
    assert.equal((await edit.view.findByLabelText("Protocol ID") as HTMLInputElement).disabled, true);
    edit.fill("Protocol name", "Updated");
    rejection = "conflict";
    edit.click("Save protocol");
    assert.match((await edit.view.findByRole("alert")).textContent ?? "", /protocol changed/);
    assert.deepEqual(saved[1], [{ ...expected, label: "Updated" }, revision]);
    assert.equal(closed, 1);
    edit.click("Delete");
    assert.equal(removed.length, 0);
    edit.click("Cancel");
    assert.equal((edit.view.getByLabelText("Protocol name") as HTMLInputElement).value, "Updated");
    rejection = "inUse";
    edit.click("Delete");
    edit.click("Delete protocol");
    assert.match((await edit.view.findByRole("alert")).textContent ?? "", /model still uses/);
    assert.deepEqual(removed[0], ["custom-paint", revision]);
    assert.deepEqual(selected, ["custom-paint"]);
    rejection = "";
    edit.click("Delete");
    edit.click("Delete protocol");
    await waitFor(() => assert.equal(closed, 2));
    assert.deepEqual(selected, ["custom-paint", ""]);
  } finally {
    cleanup();
    await new Promise(resolve => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});
