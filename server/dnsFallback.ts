// DNS fallback for the NovelAI image host (added 2026-12-05).
//
// NovelAI's authoritative DNS started returning NXDOMAIN for
// image.novelai.net (the record is gone from their Cloudflare zone),
// while the backend itself is still alive behind the same Cloudflare
// anycast IPs as novelai.net / www.novelai.net (verified: a request
// pinned to those IPs returns the real API, e.g. 401 without a token).
// The official web client kept working for a while off cached DNS,
// but this server resolves fresh and every upstream call failed with
// ENOTFOUND.
//
// installNovelaiDnsFallback() wraps dns.lookup so that ONLY when the
// normal lookup fails for a pinned host does it answer with the
// pinned IPs. While NovelAI's DNS is healthy nothing changes, and if
// they restore the record this code simply never fires. The pinned
// IPs are Cloudflare anycast for the novelai.net zone, so TLS SNI /
// Host and certificate validation still use the real hostname.
import dns from "node:dns";
import type * as dnsTypes from "node:dns";

const PINNED: Record<string, string[]> = {
  "image.novelai.net": ["104.20.39.223", "172.66.159.133"],
};

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dnsTypes.LookupAddress[],
  family?: number,
) => void;

export function installNovelaiDnsFallback(): void {
  const orig = dns.lookup as unknown as (
    hostname: string,
    options: dnsTypes.LookupOptions,
    callback: LookupCallback,
  ) => void;
  const patched = (
    hostname: string,
    options: dnsTypes.LookupOptions | LookupCallback,
    callback?: LookupCallback,
  ): void => {
    const cb: LookupCallback =
      typeof options === "function" ? options : (callback as LookupCallback);
    const opts: dnsTypes.LookupOptions =
      typeof options === "function" ? {} : options;
    orig(hostname, opts, (err, address, family) => {
      const ips = err ? PINNED[hostname] : undefined;
      if (!ips || (opts.family && opts.family !== 4)) {
        cb(err, address, family);
        return;
      }
      if (opts.all) {
        cb(null, ips.map((a) => ({ address: a, family: 4 })));
        return;
      }
      cb(null, ips[0], 4);
    });
  };
  (dns as { lookup: unknown }).lookup = patched;
}
