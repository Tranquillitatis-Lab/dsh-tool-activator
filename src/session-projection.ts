/**
 * The activation projection is host-only: it carries no client view, so it
 * registers through the host-only overload and needs no SessionProjectionMap
 * entry. Kept as a module so the type-only import in host.ts has a stable
 * specifier.
 */
export {}
