import type { Person, ShareRole } from '../sync/contract';

export const SHARE_ROLES: readonly ShareRole[] = ['viewer', 'editor', 'manager'];

/** Shown when the server refuses a role that a folder above already gives. */
export const ROLE_INHERITED_MESSAGE = 'Their access comes from a folder above.';

export interface PersonAccess {
  /** The role a folder above gives this person here; null when none does. */
  floor: ShareRole | null;
  /** The roles the person's menu offers. */
  roles: readonly ShareRole[];
  /** Remove access is offered only when no folder above grants access. */
  removable: boolean;
  /** Choosing `floor` ends the person's raise above it instead of setting a role. */
  lowerToFloorRemoves: boolean;
}

/** One rule for every people menu: a sub-item can raise a role but never lower one from a folder above. */
export function personAccess(person: Person, splitPending: boolean): PersonAccess {
  if (person.role === 'owner') return { floor: null, roles: [], removable: false, lowerToFloorRemoves: false };
  const role: ShareRole = person.role;
  // Until the first invite splits the item, everyone listed has access from the folder above.
  const floor = splitPending || person.inherited ? role : person.inheritedRole ?? null;
  if (floor === null) return { floor, roles: SHARE_ROLES, removable: true, lowerToFloorRemoves: false };
  const rank = (candidate: ShareRole) => SHARE_ROLES.indexOf(candidate);
  // At the floor there is nothing to choose but a raise; above it, the floor ends the raise.
  const roles = SHARE_ROLES.filter((candidate) => role === floor ? rank(candidate) > rank(floor) : rank(candidate) >= rank(floor));
  return { floor, roles, removable: false, lowerToFloorRemoves: role !== floor };
}
