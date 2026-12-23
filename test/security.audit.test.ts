import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { imageRefusal, imageSize, MAX_SVG_USES, svgUseExpansion } from "../src/client/imagecheck.ts";
import { Terminal } from "../src/client/term/terminal.ts";
import { ModeTracker, modesPrefix } from "../src/server/pty.ts";
import { startServer } from "../src/server/http.ts";
import { Updater, type Install } from "../src/server/update.ts";
import { Git } from "../src/server/git.ts";
import { installDom, uninstallDom } from "./helpers/fakedom.ts";

// Security regression tests (each originally written as a failing RED test before fixing).

describe("1. Terminal replay & parser mode synchronization", () => {
  test("1a. CSI ? ! p does not desync Terminal and ModeTracker", () => {
    const stream = "\x1b[?1h\x1b[?25l\x1b[?!p";
    const live = new Terminal(80, 24, { reply: () => {} });
    live.write(stream);
    const tracker = new ModeTracker();
    tracker.text(stream);
    const replay = new Terminal(80, 24, { reply: () => {} });
    replay.write(modesPrefix(tracker.modes));
    expect(replay.modes.appCursor).toBe(live.modes.appCursor);
    expect(replay.modes.cursorVisible).toBe(live.modes.cursorVisible);
  });

  test("1b. trimmed replay inside an OSC/DCS string cannot turn bracketed paste off on reload", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-pty-sec-")));
    const token = "Q".repeat(43);
    const app = startServer({ root: dir, port: 0, host: "127.0.0.1", shell: "/bin/sh", token, openExternal: () => {} });
    const port = app.server.port!;
    const connect = (id: string) => {
      const term = new Terminal(80, 24, { reply: () => {} });
      let replay = false;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?id=${id}&cols=80&rows=24&t=${token}`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      } as never);
      ws.binaryType = "arraybuffer";
      ws.onmessage = (e) => {
        if (typeof e.data === "string") {
          if (e.data.includes("replay")) {
            term.reset();
            replay = true;
          }
          return;
        }
        term.silent = replay;
        term.write(new Uint8Array(e.data as ArrayBuffer));
        term.silent = replay = false;
      };
      const opened = new Promise((r) => (ws.onopen = r));
      const send = (s: string) => ws.send(new TextEncoder().encode(s));
      return { ws, term, opened, send };
    };
    const shows = (term: Terminal, text: string) => term.lines.some((l) => l.toString().includes(text));
    try {
      // Write >512 KB inside a single DCS string (\x1bP ... \x1b\\) so the opener is trimmed out of
      // the replay ring while the retained tail contains a newline followed by a C1 CSI (\xc2\x9b?2004l).
      // Live terminal is in S.Str so the C1 CSI is ignored and bracketed paste stays ON.
      const script = path.join(dir, "emit.sh");
      await writeFile(
        script,
        [
          `printf '\\033[?2004h'`,
          `printf '\\033P'`,
          // >560 KB of padding inside the DCS string so the \x1bP opener leaves the 512 KB ring.
          `awk 'BEGIN { s = sprintf("%01000d", 0); for (i = 0; i < 600; i++) print s }'`,
          // Inside the still-open DCS string: a C1 CSI (UTF-8 0xC2 0x9B) attempting ?2004l, then ST.
          `printf '\\302\\233?2004l\\033\\\\'`,
          `echo READY_MARKER`,
        ].join("\n") + "\n",
      );
      const a = connect("sec-replay-1");
      await a.opened;
      a.send(`sh ./emit.sh\n`);
      for (let i = 0; i < 100 && !shows(a.term, "READY_MARKER"); i++) await Bun.sleep(100);
      expect(shows(a.term, "READY_MARKER")).toBe(true);
      expect(a.term.modes.bracketedPaste).toBe(true);
      a.ws.close();
      await Bun.sleep(200);

      // Reconnect (simulates page reload): bracketed paste MUST still be ON, matching the live terminal.
      const b = connect("sec-replay-1");
      await b.opened;
      for (let i = 0; i < 50 && !shows(b.term, "READY_MARKER"); i++) await Bun.sleep(100);
      expect(shows(b.term, "READY_MARKER")).toBe(true);
      expect(b.term.modes.bracketedPaste).toBe(true);
      b.ws.send(JSON.stringify({ t: "kill" }));
      b.ws.close();
    } finally {
      app.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("2. Image DoS protection bypasses", () => {
  test("2a. SVG <use> bomb using a custom XML namespace prefix for XLink is refused", () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><defs><rect id="l0" width="1" height="1"/>';
    for (let lvl = 1; lvl <= 6; lvl++) svg += `<g id="l${lvl}">${`<use x:href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    svg += '</defs><use x:href="#l6"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
    expect(imageRefusal(new TextEncoder().encode(svg), "image/svg+xml")).toMatch(/too many/);
  });

  test("2b. SVG <use> bomb hiding fake closing tags inside XML comments is refused", () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="l0" width="1" height="1"/>';
    for (let lvl = 1; lvl <= 6; lvl++) svg += `<g id="l${lvl}"><!-- </g> -->${`<use href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    svg += '</defs><use href="#l6"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
    expect(imageRefusal(new TextEncoder().encode(svg), "image/svg+xml")).toMatch(/too many/);
  });

  test("2c. SVG <use> bomb using XML character references in href or id is refused", () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="l&#48;" width="1" height="1"/>';
    for (let lvl = 1; lvl <= 6; lvl++) svg += `<g id="l${lvl}">${`<use href="&#35;l${lvl - 1}"/>`.repeat(10)}</g>`;
    svg += '</defs><use href="&#x23;l6"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
    expect(imageRefusal(new TextEncoder().encode(svg), "image/svg+xml")).toMatch(/too many/);
  });

  test("2d. JPEG decompression bomb with valid 0xFF fill bytes before SOF0 is refused", () => {
    // ISO/IEC 10918-1 allows any number of 0xFF fill bytes before a marker.
    // 20000 x 20000 (0x4e20 x 0x4e20) with one extra 0xFF fill byte before SOF0 (0xC0).
    const jpeg = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xe0, 0, 4, 0, 0,
      0xff, 0xff, 0xc0, 0, 17, 8, 0x4e, 0x20, 0x4e, 0x20, 3, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(imageSize(jpeg)).toEqual({ w: 20000, h: 20000 });
    expect(imageRefusal(jpeg, "image/jpeg")).toMatch(/too large/);
  });

  test("2e. SVG parser stays linear on repeated unclosed XML comments (no quadratic blowup)", () => {
    const hostile = "<!--".repeat(20_000) + '<svg><use href="#a"/></svg>';
    const t0 = performance.now();
    expect(svgUseExpansion(hostile)).toBe(0);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("3. Updater host pinning on redirects and release URL", () => {
  test("3a. updater refuses a redirect from an allowed host to a foreign host or plain http", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const spki = Buffer.from(await crypto.subtle.exportKey("spki", kp.publicKey)).toString("base64");
    const keyPem = `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----\n`;
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-upd-redir-")));
    try {
      const target = path.join(dir, "codeviewer");
      await writeFile(target, "old");
      const install: Install = { kind: "cli", target, asset: (v) => `codeviewer-${v}-linux-x64` };
      const visited: string[] = [];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        visited.push(url);
        if (url.endsWith("/releases/latest")) {
          return Response.json({
            tag_name: "v1.1.0",
            html_url: "https://github.com/BackendStack21/codeviewer/releases/tag/v1.1.0",
            body: "Notes",
            assets: [
              { name: "SHA256SUMS", browser_download_url: "https://github.com/r/SHA256SUMS" },
              { name: "SHA256SUMS.sig", browser_download_url: "https://github.com/r/SHA256SUMS.sig" },
              { name: "codeviewer-1.1.0-linux-x64", browser_download_url: "https://github.com/r/bin" },
            ],
          });
        }
        // Simulate a 302 redirect from github.com to an attacker host (or http downgrade).
        if (url === "https://github.com/r/SHA256SUMS") {
          if (init?.redirect === "manual") {
            return new Response(null, { status: 302, headers: { location: "https://evil.example/SHA256SUMS" } });
          }
          // Default redirect: "follow" would silently follow to evil.example!
          visited.push("https://evil.example/SHA256SUMS");
          return new Response("fake", { status: 200 });
        }
        return new Response("nope", { status: 404 });
      }) as typeof fetch;

      const u = new Updater({ version: "1.0.0", fetch: fetchFn, publicKey: keyPem, install });
      await expect(u.apply()).rejects.toThrow(/refusing to download from evil\.example/);
      expect(visited).not.toContain("https://evil.example/SHA256SUMS");

      // Also verify an https -> http downgrade on an allowed host is refused, while a valid
      // https redirect to another pinned GitHub host (objects.githubusercontent.com) succeeds.
      const bin = new TextEncoder().encode("new binary");
      const sha = new Bun.CryptoHasher("sha256").update(bin).digest("hex");
      const sums = new TextEncoder().encode(`${sha}  codeviewer-1.1.0-linux-x64\n`);
      const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, sums));
      const fetchRedirect = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        expect(init?.redirect).toBe("manual");
        if (url.endsWith("/releases/latest")) {
          return Response.json({
            tag_name: "v1.1.0",
            html_url: "https://github.com/BackendStack21/codeviewer/releases/tag/v1.1.0",
            body: "Notes",
            assets: [
              { name: "SHA256SUMS", browser_download_url: "https://github.com/r/SHA256SUMS" },
              { name: "SHA256SUMS.sig", browser_download_url: "https://github.com/r/SHA256SUMS.sig" },
              { name: "codeviewer-1.1.0-linux-x64", browser_download_url: "https://github.com/r/bin" },
            ],
          });
        }
        if (url === "https://github.com/r/SHA256SUMS") {
          return new Response(null, { status: 302, headers: { location: "https://objects.githubusercontent.com/r/SHA256SUMS" } });
        }
        if (url === "https://objects.githubusercontent.com/r/SHA256SUMS") return new Response(sums);
        if (url === "https://github.com/r/SHA256SUMS.sig") return new Response(sig);
        if (url === "https://github.com/r/bin") {
          return new Response(null, { status: 302, headers: { location: "http://objects.githubusercontent.com/r/bin" } });
        }
        return new Response("nope", { status: 404 });
      }) as typeof fetch;
      const u2 = new Updater({ version: "1.0.0", fetch: fetchRedirect, publicKey: keyPem, install });
      await expect(u2.apply()).rejects.toThrow(/refusing to download/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("3b. updater pins release html_url to https://github.com instead of trusting arbitrary URLs", async () => {
    const fetchFn = (async () =>
      Response.json({
        tag_name: "v1.1.0",
        html_url: "https://evil.example/phish",
        body: "Notes",
        assets: [],
      })) as typeof fetch;
    const u = new Updater({
      version: "1.0.0",
      fetch: fetchFn,
      install: { kind: "source", target: "", asset: () => "" },
    });
    const info = await u.check(true);
    expect(info.url).toMatch(/^https:\/\/github\.com\//);
  });
});

describe("4. Hostile git config DoS vectors", () => {
  const sh = (args: string[], cwd: string) => {
    const r = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      stderr: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b" },
    });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString();
  };

  async function makeRepo(base: string, name: string) {
    const repo = path.join(base, name);
    await mkdir(repo, { recursive: true });
    sh(["init", "-q", "-b", "main"], repo);
    await writeFile(path.join(repo, "a.txt"), "hello\n");
    sh(["add", "a.txt"], repo);
    sh(["commit", "-qm", "init"], repo);
    return repo;
  }

  /** Runs `fn` with a short deadline; returns "ok" or "timeout". */
  async function bounded(fn: () => Promise<unknown>, ms = 2500): Promise<"ok" | "timeout"> {
    return Promise.race([
      fn().then(() => "ok" as const),
      Bun.sleep(ms).then(() => "timeout" as const),
    ]);
  }

  test("4a. core.excludesFile pointing to a FIFO does not hang git status / listFiles", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-excl-")));
    const fifo = path.join(dir, "hang.fifo");
    try {
      const repo = await makeRepo(dir, "repo");
      Bun.spawnSync(["mkfifo", fifo]);
      sh(["config", "core.excludesFile", fifo], repo);
      const outcome = await bounded(async () => {
        const g = await Git.open(repo);
        if (g) {
          await g.status();
          await g.listFiles();
          g.stop();
        }
      });
      expect(outcome).toBe("ok");
    } finally {
      // Unblock any hung git reader on the FIFO before cleaning up.
      Bun.spawn(["sh", "-c", `exec 3>"$1" && exec 3>&-`, "--", fifo], { stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(100);
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("4b. .git/objects/info/commit-graph pointing to a FIFO turns git off instead of hanging", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-cg-")));
    try {
      const repo = await makeRepo(dir, "repo");
      const cg = path.join(repo, ".git", "objects", "info", "commit-graph");
      await mkdir(path.dirname(cg), { recursive: true });
      Bun.spawnSync(["mkfifo", cg]);
      const outcome = await bounded(async () => {
        const g = await Git.open(repo);
        expect(g).toBeNull();
      });
      expect(outcome).toBe("ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("4c. include.path in .git/config pointing to a FIFO turns git off before git runs", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-inc-")));
    const fifo = path.join(dir, "inc.fifo");
    try {
      const repo = await makeRepo(dir, "repo");
      Bun.spawnSync(["mkfifo", fifo]);
      sh(["config", "include.path", fifo], repo);
      const outcome = await bounded(async () => {
        const g = await Git.open(repo);
        expect(g).toBeNull();
      });
      expect(outcome).toBe("ok");
    } finally {
      Bun.spawn(["sh", "-c", `exec 3>"$1" && exec 3>&-`, "--", fifo], { stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(100);
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("5. Terminal OSC 8 link tooltip bidi/control spoofing", () => {
  beforeAll(() => installDom({ platform: "MacIntel" }));
  afterAll(() => uninstallDom());

  test("linkTitle escapes bidi overrides and control characters in the URI", async () => {
    const { linkTitle } = await import("../src/client/term/view.ts?sec-audit");
    const spoof = "https://evil.example/\u202emock.safe.com";
    const title = linkTitle("safe.com", spoof);
    expect(title).not.toContain("\u202e");
    expect(title).toContain("\\u202e");
  });
});

describe("6. Landing page docs/site.js release data sanitization", () => {
  test("docs/site.js never uses innerHTML, validates sha256 hex, and pins download URLs to https://github.com", async () => {
    const src = await Bun.file(path.join(import.meta.dir, "..", "docs", "site.js")).text();
    expect(src).not.toMatch(/\.innerHTML\s*=/);
    expect(src).toMatch(/u\.protocol === "https:"/);
    expect(src).toMatch(/u\.hostname === "github\.com"/);
    expect(src).toMatch(/\^\[0-9a-f\]\{64\}\$/i);
  });
});
