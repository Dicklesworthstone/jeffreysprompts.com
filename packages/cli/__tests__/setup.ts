/**
 * Loaded by bunfig.toml before every CLI test. Without it a test that forgets
 * to isolate itself calls the live site, rewrites your own jfp settings and
 * replaces your clipboard. Tests that need a server or a home folder still
 * set their own.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "jfp-tests-"));
const bin = join(home, "bin");
mkdirSync(bin);
// Copied text lands in $HOME/clipboard.txt, where a test can read it.
for (const clipboard of ["pbcopy", "wl-copy", "xclip"]) {
  writeFileSync(join(bin, clipboard), '#!/bin/sh\ncat > "${0%/*}/../clipboard.txt"\n', { mode: 0o755 });
}

process.env.HOME = home;
delete process.env.XDG_CONFIG_HOME;
delete process.env.JFP_TOKEN;
process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
// Nothing listens on port 9: a request to any outside address is refused at once.
process.env.HTTPS_PROXY = "http://127.0.0.1:9";
process.env.HTTP_PROXY = "http://127.0.0.1:9";
process.env.NO_PROXY = "localhost,127.0.0.1";
