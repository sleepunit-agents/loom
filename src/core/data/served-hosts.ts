/** The one rule for which Host names the MCP door answers to.
 *
 * A browser can be steered to this program under a name its owner never chose (DNS rebinding), so the door
 * answers only where the program is known to be served: the loopback names, the host of the configured
 * public origin (a TLS-terminating proxy in front passes that Host through), and the names the operator
 * lists in LOOM_ALLOWED_HOSTS, such as a LAN address or a tailnet name that forwards to the listener.
 * Ports are not compared: the name is what a rebinding attack changes.
 */
const LOOPBACK: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** LOOM_ALLOWED_HOSTS: host names or addresses separated by commas or spaces, each without scheme, port or
 * path (an IPv6 address in brackets). A value that is not such a name is an error rather than ignored, so
 * a mistyped entry cannot silently leave a name refused or widen what is allowed. */
export function allowedHosts(env: NodeJS.ProcessEnv): string[] {
  return (env.LOOM_ALLOWED_HOSTS ?? '').split(/[\s,]+/).filter(Boolean).map(entry => {
    let name: string | undefined;
    if (/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])$/.test(entry)) {
      try { name = new URL(`http://${entry}`).hostname; } catch { /* reported below */ }
    }
    if (!name) throw new Error(`LOOM_ALLOWED_HOSTS: "${entry}" is not a host name or address (no scheme, port or path)`);
    return name;
  });
}

/** The name a request was addressed to, as the HTTP listener built it from the Host header. */
export function requestHostName(request: Request): string {
  return new URL(request.url).hostname;
}

export function hostServed(request: Request, served: { publicOrigin?: string; hosts?: readonly string[] }): boolean {
  const name = requestHostName(request);
  return LOOPBACK.includes(name) || served.publicOrigin !== undefined && new URL(served.publicOrigin).hostname === name
    || (served.hosts ?? []).includes(name);
}
