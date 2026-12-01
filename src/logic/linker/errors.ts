/**
 * Thrown when an entity id is not a content hash.
 */
export class InvalidEntityIdError extends Error {
  constructor(entityId: string) {
    super(`The entity id '${entityId}' is not a valid content hash`)
  }
}

/**
 * Thrown when an entity file is larger than the Catalyst accepts.
 */
export class EntityFileTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`The entity file exceeds the ${maxBytes / (1024 * 1024)} MiB entity file limit`)
  }
}
