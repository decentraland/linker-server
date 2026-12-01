import type { AuthChain } from '@dcl/schemas'

export interface ValidationResult {
  ok: boolean
  signerAddress: string
  signedEntityId?: string
  error?: string
}

export interface UploadResult {
  success: boolean
  response?: unknown
  status?: number
  error?: string
  /** The catalyst's Retry-After header on a rejected upload, so clients can back off. */
  retryAfter?: string
}

export interface UploadOptions {
  /** Forward the files as one batch of a partial (multi-request) deployment. */
  partial?: boolean
}

export type UploadFiles = Record<
  string,
  {
    fieldname: string
    value: Buffer
  }
>

export interface ILinkerComponent {
  /**
   * Validates an auth chain signature
   *
   * @param authChain - The auth chain to validate
   * @returns Validation result with signer address if valid
   */
  validateAuthChain: (authChain: AuthChain) => Promise<ValidationResult>

  /**
   * Uploads an entity to the Catalyst
   *
   * @param entityId - The entity ID
   * @param files - The files to upload (from multipart form data)
   * @param options - Upload options
   * @returns Upload result
   */
  uploadToCatalyst: (entityId: string, files: UploadFiles, options?: UploadOptions) => Promise<UploadResult>

  /**
   * Reads the entity file of a partial deployment staged on the Catalyst
   *
   * @param entityId - The entity ID
   * @returns The entity file contents, or undefined when the Catalyst doesn't have it
   */
  getStagedEntityFile: (entityId: string) => Promise<Uint8Array | undefined>
}
