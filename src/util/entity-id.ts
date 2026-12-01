import { hashV0, hashV1 } from '@dcl/hashing'
import { IPFSv1, IPFSv2 } from '@dcl/schemas'

// The Catalyst's own cap on entity files.
export const MAX_ENTITY_FILE_SIZE_BYTES = 10 * 1024 * 1024

/**
 * Checks that an entity id is a content hash (CIDv0 or CIDv1).
 *
 * @param entityId - The entity id to check
 * @returns Whether the entity id is a valid content hash
 */
export function isValidEntityId(entityId: string): boolean {
  return IPFSv1.validate(entityId) || IPFSv2.validate(entityId)
}

/**
 * Checks that a file hashes to the entity id, the way the catalyst picks the entity file of a deployment.
 *
 * @param entityId - The entity id
 * @param file - The entity file contents
 * @returns Whether the file is the entity file for the id
 */
export async function isEntityFileOf(entityId: string, file: Uint8Array): Promise<boolean> {
  const hash = IPFSv2.validate(entityId) ? await hashV1(file) : await hashV0(file)
  return hash === entityId
}

/**
 * Checks that an entity id can be deployed in batches, which the Catalyst only accepts for CIDv1 ids.
 *
 * @param entityId - The entity id to check
 * @returns Whether the entity id is a CIDv1
 */
export function isPartialEntityId(entityId: string): boolean {
  return IPFSv2.validate(entityId)
}
