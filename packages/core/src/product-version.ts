/**
 * The one product version string (DD-FND-101).
 *
 * The CLI, the kernel server and the local bridge all report the same value;
 * keeping a single literal here keeps `evolve --version`, `install`, the
 * `install/` destination and the IPC handshake from drifting apart.
 */
export const PRODUCT_VERSION = "0.1.0-alpha.2";
