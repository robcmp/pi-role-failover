import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Role failover extension entry point.
 *
 * Tasks 1-4 only wire the config loader, failure classifier, and shared cooldown
 * store together. Virtual model registration and routing are added later.
 */
export default function roleFailover(_pi: ExtensionAPI): void {
  // Intentionally empty: later tasks register `failover/<role>` virtual models
  // and the lifecycle handlers that drive routing.
}
