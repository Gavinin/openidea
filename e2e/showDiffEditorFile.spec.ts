/**
 * Show Diff over the editor through the VCS Operations popup: it targets the editor's file, not
 * the file the Project view still has selected. Git is stubbed at the IPC layer.
 */
import type { MemoryBackend } from "../src/editor/core/backend";
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const TABLIST = "Editor tabs";

test("Show Diff from the VCS Operations popup opens the editor's file, not the Project view selection", async ({
  workbench: page,
}) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async (root) => {
    const changes = ["build.gradle.kts", "README.md"].map((relPath) => ({
      path: `${root}/${relPath}`,
      relPath,
      staged: null,
      unstaged: "modified",
      renamedFrom: null,
    }));
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, head: "main", headCommit: "1111111" }];
    h.vcs_branch_info = () => ({ head: "main", headCommit: "1111111", operation: null });
    h.vcs_status = () => changes;
    h.vcs_file_at = () => "";
    h.vcs_compare_scope = () => ({ repositories: [root], skippedPaths: [], singleFile: true });
    const store = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ store);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  }, ROOT);

  // The Project view keeps README.md selected while the editor goes back to build.gradle.kts.
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await page
    .getByRole("tablist", { name: TABLIST })
    .getByRole("tab", { name: "build.gradle.kts", exact: true })
    .click();
  await editor.locator(".cm-content").click();

  await page.keyboard.press("Control+v");
  await page.getByRole("menuitem", { name: /Show Diff/ }).click();

  await expect(page.getByRole("tab", { name: "build.gradle.kts (HEAD ↔ Your version)" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "README.md (HEAD ↔ Your version)" })).toHaveCount(0);
});

for (const mode of ["split", "unified"] as const) {
  test(`attached ${mode} diff only colours the working-file version`, async ({ workbench: page }) => {
    await stubDesktop(page);
    const { revision, file } = await page.evaluate(
      async ({ root, mode }) => {
        const path = `${root}/palette.txt`;
        const before = "revision sample";
        const after = "working sample";
        const rev = mode === "split" ? "HEAD" : ":0";
        const backendPath = "/src/editor/core/backend.ts";
        const { docBackend } = await import(/* @vite-ignore */ backendPath);
        const backend = docBackend() as MemoryBackend;
        const bytes = new TextEncoder().encode(JSON.stringify({ repo: root, revision: rev, path }));
        const encoded = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        const uri = `git-revision:${encoded}/palette.txt`;
        backend.files.set(path, after);
        backend.files.set(uri, before);
        const h = window.__ipc.handlers;
        h.vcs_file_at = () => before;
        h.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
        const storePath = "/src/features/vcs/store.ts";
        const { useVcs } = await import(/* @vite-ignore */ storePath);
        useVcs.setState({ root, repo: root, roots: [root] });
        // Even if a mock (or a mismatched host) returns a sidecar for the revision, do not draw it.
        h.lsp_semantic_tokens = () => ({
          data: [0, 0, 7, 0, 0],
          tokenTypes: ["keyword"],
          tokenModifiers: [],
          pluginPalette: { version: 1, styles: [{ light: 0x006747, dark: 0x65dba9 }], data: [0, 0, 7, 0] },
        });
        const inputPath = "/src/features/vcs/diffInput.ts";
        const { openDiff } = await import(/* @vite-ignore */ inputPath);
        await openDiff({ path, left: { type: "rev", rev }, right: { type: "worktree" }, mode });
        return { revision: uri, file: path };
      },
      { root: ROOT, mode },
    );

    const line = page.locator(".cm-content .cm-line").filter({ hasText: "working sample" });
    const mark = line.locator(".cm-sem-plugin-palette");
    await expect(mark).toHaveText("working");
    await expect(mark).toHaveCSS("color", "rgb(0, 103, 71)");
    await expect(
      page.locator(".cm-content, .cm-diffChunkRows-deleted").getByText("revision sample", { exact: true }).first(),
    ).toBeVisible();
    await expect(page.locator(".cm-sem-plugin-palette").filter({ hasText: "revisio" })).toHaveCount(0);
    const docs = await page.evaluate(
      async ({ revision, file }) => {
        const backendPath = "/src/editor/core/backend.ts";
        const { docBackend } = await import(/* @vite-ignore */ backendPath);
        return [...(docBackend() as MemoryBackend).docs.values()]
          .filter((doc) => doc.path === revision || doc.path === file)
          .map(({ id, uri }) => ({ id, uri }));
      },
      { revision, file },
    );
    expect(docs.map((d) => d.uri)).toContain(revision);
    expect(await ipcCalls(page, "lsp_semantic_tokens")).toContainEqual({ doc: docs.find((d) => !d.uri)?.id });
  });
}
