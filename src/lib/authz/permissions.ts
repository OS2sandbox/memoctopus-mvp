// Pure predicates over an already-resolved Principal. A disabled principal is
// denied regardless of what its capability list says.
import type { Capability, Principal } from './types';

export function hasCapability(p: Principal, cap: Capability): boolean {
  return !p.disabled && p.capabilities.includes(cap);
}

export function hasAnyCapability(p: Principal, caps: readonly Capability[]): boolean {
  return caps.some((c) => hasCapability(p, c));
}
