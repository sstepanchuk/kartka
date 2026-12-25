// The probe's TLS certificate (docs/DEV.md 2): the browser loads the shell and the cards at their real https origins
// (the example config's hosts), so the page's CSP, its Origin and its secure context are the deployed ones. One
// self-signed certificate per run, for those host names only, made with the openssl command; the browser trusts its
// key alone (`--ignore-certificate-errors-spki-list`, cdp.ts), never any other certificate error.

import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

export type Cert = {
  key: string;
  cert: string /** base64 sha256 of the public key (SPKI), as Chrome's flag takes it. */;
  spki: string;
};

export async function makeCert(dir: string, hosts: readonly string[]): Promise<Cert> {
  const tmp = await mkdtemp(join(dir, "tls-"));
  try {
    const keyFile = join(tmp, "key.pem");
    const certFile = join(tmp, "cert.pem");
    const r = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "2",
        "-subj",
        `/CN=${hosts[0]}`,
        "-addext",
        `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(",")}`,
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { encoding: "utf8" },
    );
    if (r.status !== 0)
      throw new Error(`openssl could not make the probe's certificate: ${r.error?.message ?? r.stderr.trim()}`);
    const [key, cert] = await Promise.all([readFile(keyFile, "utf8"), readFile(certFile, "utf8")]);
    const der = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
    return { key, cert, spki: createHash("sha256").update(der).digest("base64") };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
