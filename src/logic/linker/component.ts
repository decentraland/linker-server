import { Wallet } from '@ethersproject/wallet'
import { createContentClient } from 'dcl-catalyst-client'
import type { IConfigComponent, ILoggerComponent } from '@well-known-components/interfaces'
import { type IFetchComponent, isErrorWithMessage } from '@dcl/core-commons'
import { Authenticator } from '@dcl/crypto'
import { type AuthChain, AuthLinkType } from '@dcl/schemas'
import { EntityFileTooLargeError, InvalidEntityIdError } from './errors'
import { CatalystHttpError } from '../../util/CatalystHttpError'
import { MAX_ENTITY_FILE_SIZE_BYTES, isValidEntityId } from '../../util/entity-id'
import type { ILinkerComponent, UploadFiles, UploadOptions, UploadResult, ValidationResult } from './types'
import type { ISecretsComponent } from '../../adapters/secrets'

// Catalyst deployments accept an optional 10-minute window plus the custom origin/timeout
// headers the linker has always sent.
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000
const UPLOAD_HEADERS = Object.freeze({ 'x-upload-origin': 'dcl_linker', 'X-Extend-CF-Timeout': '600' })
const DEFAULT_STAGED_ENTITY_TIMEOUT_MS = 30 * 1000
// Error bodies are only used for their message, so anything past this is cut off.
const MAX_ERROR_TEXT_BYTES = 64 * 1024
// A 202 lists every missing hash, which can't outgrow the entity file listing them.
const MAX_SUCCESS_TEXT_BYTES = MAX_ENTITY_FILE_SIZE_BYTES

// Reads at most maxBytes of a response body, cancelling the rest so the connection is released.
async function readUpTo(response: Response, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const reader = response.body?.getReader()
  if (!reader) return { bytes: Buffer.alloc(0), truncated: false }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return { bytes: Buffer.concat(chunks), truncated: false }
      chunks.push(value)
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        return { bytes: Buffer.concat(chunks).subarray(0, maxBytes), truncated: true }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
}

async function readResponseText(response: Response): Promise<string> {
  const ok = response.status >= 200 && response.status <= 299
  const { bytes, truncated } = await readUpTo(response, ok ? MAX_SUCCESS_TEXT_BYTES : MAX_ERROR_TEXT_BYTES)
  // A cut success body would hand the client broken JSON, so fail instead.
  if (ok && truncated) {
    throw new CatalystHttpError(502, `The Catalyst response is larger than ${MAX_SUCCESS_TEXT_BYTES} bytes`)
  }
  return bytes.toString('utf-8')
}

async function readEntityFile(response: Response): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > MAX_ENTITY_FILE_SIZE_BYTES) {
    await response.body?.cancel()
    throw new EntityFileTooLargeError(MAX_ENTITY_FILE_SIZE_BYTES)
  }
  const { bytes, truncated } = await readUpTo(response, MAX_ENTITY_FILE_SIZE_BYTES)
  if (truncated) {
    throw new EntityFileTooLargeError(MAX_ENTITY_FILE_SIZE_BYTES)
  }
  return bytes
}

// The fetcher's own timeout stops at the response headers, so this deadline also covers reading the body.
async function withDeadline<T>(
  timeoutMs: number,
  action: string,
  run: (abortController: AbortController) => Promise<T>
): Promise<T> {
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), timeoutMs)
  try {
    return await run(abortController)
  } catch (error) {
    if (abortController.signal.aborted) {
      throw new CatalystHttpError(504, `The Catalyst timed out ${action}`)
    }
    if (error instanceof CatalystHttpError || error instanceof EntityFileTooLargeError) {
      throw error
    }
    const reason = isErrorWithMessage(error) ? error.message : 'Unknown error'
    throw new CatalystHttpError(502, `Could not reach the Catalyst ${action}: ${reason}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Creates the Linker component
 *
 * Handles entity validation and uploading:
 * 1. Validates auth chains
 * 2. Signs entities with the server wallet
 * 3. Uploads entities to the Catalyst
 *
 * @param components Required components: config, logs, secrets
 * @returns ILinkerComponent implementation
 */
export async function createLinkerComponent(components: {
  config: IConfigComponent
  logs: ILoggerComponent
  secrets: ISecretsComponent
  fetcher: IFetchComponent
}): Promise<ILinkerComponent> {
  const { config, logs, secrets, fetcher } = components
  const logger = logs.getLogger('linker-component')

  const [catalystDomain, awsSecretId, uploadTimeoutMs, stagedEntityTimeoutMs] = await Promise.all([
    config.requireString('CATALYST_DOMAIN'),
    config.requireString('AWS_SECRET_ID'),
    config.getNumber('CATALYST_UPLOAD_TIMEOUT_MS'),
    config.getNumber('CATALYST_STAGED_ENTITY_TIMEOUT_MS')
  ])
  const uploadTimeout = uploadTimeoutMs || DEFAULT_UPLOAD_TIMEOUT_MS
  const stagedEntityTimeout = stagedEntityTimeoutMs || DEFAULT_STAGED_ENTITY_TIMEOUT_MS

  const contentClient = createContentClient({ url: `https://${catalystDomain}/content`, fetcher })

  /**
   * Validates an auth chain signature
   *
   * @param authChain - The auth chain to validate
   * @returns Validation result with signer address if valid
   */
  async function validateAuthChain(authChain: AuthChain): Promise<ValidationResult> {
    const authSignedEntity = authChain.find((a) => a.type === AuthLinkType.ECDSA_PERSONAL_SIGNED_ENTITY)
    if (!authSignedEntity?.signature) {
      return { ok: false, signerAddress: '', error: 'No signature' }
    }

    const validationResult = await Authenticator.validateSignature(
      authSignedEntity.payload,
      authChain,
      null as unknown as Parameters<typeof Authenticator.validateSignature>[2]
    )

    if (!validationResult.ok) {
      return { ok: false, signerAddress: '', error: 'Invalid signature' }
    }

    const signerAddress = Authenticator.ownerAddress(authChain)
    return { ok: true, signerAddress, signedEntityId: authSignedEntity.payload }
  }

  /**
   * Uploads an entity to the Catalyst
   *
   * @param entityId - The entity ID
   * @param files - The files to upload (from multipart form data)
   * @param options - Upload options
   * @returns Upload result
   */
  async function uploadToCatalyst(
    entityId: string,
    files: UploadFiles,
    options: UploadOptions = {}
  ): Promise<UploadResult> {
    try {
      // Get secret and create wallet
      const secretString = await secrets.getSecret(awsSecretId)
      const secretJson = JSON.parse(secretString)
      const wallet = new Wallet(secretJson.private_key)

      // Sign the entity with the server wallet
      const sig = await wallet.signMessage(entityId)
      const authChain = Authenticator.createSimpleAuthChain(entityId, wallet.address.toString(), sig)

      logger.info('Uploading to Catalyst', { catalystDomain, entityId, partial: String(!!options.partial) })

      const action = options.partial ? 'uploading a partial deployment batch' : 'uploading the deployment'
      const { status, body, retryAfter } = await withDeadline(uploadTimeout, action, async (abortController) => {
        const response = options.partial
          ? await postPartialBatch(entityId, files, authChain, abortController)
          : await deployEntity(entityId, files, authChain, abortController)
        return {
          status: response.status,
          body: await readResponseText(response),
          retryAfter: response.headers?.get('retry-after') ?? undefined
        }
      })

      if (status < 200 || status > 299) {
        const httpError = CatalystHttpError.fromResponse(status, body)
        logger.error('Catalyst upload failed', { status, response: body })
        return { success: false, status: httpError.status, error: httpError.message, retryAfter }
      }

      // The deploy succeeded (2xx). Parse the JSON body when present, but don't fail a
      // successful upload just because the body is empty or not valid JSON.
      let ret: unknown = body
      if (body) {
        try {
          ret = JSON.parse(body)
        } catch {
          ret = body
        }
      }
      logger.info('Catalyst post response', { status, response: JSON.stringify(ret) })

      return { success: true, status, response: ret }
    } catch (error) {
      const errorMessage = isErrorWithMessage(error) ? error.message : 'Unknown error'
      logger.error('Error uploading to Catalyst', { error: errorMessage })

      if (error instanceof CatalystHttpError) {
        return { success: false, status: error.status, error: error.message, retryAfter: error.retryAfter }
      }

      // Convert known Catalyst error message into a structured HttpError
      const parsed = CatalystHttpError.fromUnknown(error)
      if (parsed) {
        return { success: false, status: parsed.status, error: parsed.message }
      }

      return { success: false, error: errorMessage }
    }
  }

  async function deployEntity(
    entityId: string,
    files: UploadFiles,
    authChain: AuthChain,
    abortController: AbortController
  ): Promise<Response> {
    // The multipart field names are the content hashes (the entity file is keyed by entityId).
    const filesMap = new Map<string, Uint8Array>()
    for (const [filename, file] of Object.entries(files)) {
      filesMap.set(filename, file.value)
    }
    logger.debug('Prepared files for deployment', { fileCount: filesMap.size })

    // `deploy` returns the raw fetch Response and does not throw on HTTP errors,
    // so the caller inspects the status.
    return (await contentClient.deploy(
      { entityId, files: filesMap, authChain },
      { headers: UPLOAD_HEADERS, abortController }
    )) as Response
  }

  // Forwards exactly the files of one batch; the client drives batching and resumption.
  async function postPartialBatch(
    entityId: string,
    files: UploadFiles,
    authChain: AuthChain,
    abortController: AbortController
  ): Promise<Response> {
    const form = new FormData()
    form.append('entityId', entityId)
    form.append('partial', 'true')
    authChain.forEach((link, index) => {
      form.append(`authChain[${index}][type]`, link.type)
      form.append(`authChain[${index}][payload]`, link.payload)
      form.append(`authChain[${index}][signature]`, link.signature ?? '')
    })
    for (const [hash, file] of Object.entries(files)) {
      form.append(hash, new Blob([file.value as Uint8Array<ArrayBuffer>]), hash)
    }
    logger.debug('Prepared partial deployment batch', { fileCount: Object.keys(files).length })

    return fetcher.fetch(`https://${catalystDomain}/content/entities?partial=true`, {
      method: 'POST',
      body: form,
      headers: UPLOAD_HEADERS,
      abortController
    })
  }

  /**
   * Reads the entity file of a partial deployment staged on the Catalyst
   *
   * @param entityId - The entity ID
   * @returns The entity file contents, or undefined when the Catalyst doesn't have it
   */
  async function getStagedEntityFile(entityId: string): Promise<Uint8Array | undefined> {
    if (!isValidEntityId(entityId)) {
      throw new InvalidEntityIdError(entityId)
    }
    return withDeadline(stagedEntityTimeout, 'reading the staged entity file', async (abortController) => {
      const response = await fetcher.fetch(`https://${catalystDomain}/content/contents/${entityId}`, {
        abortController
      })
      if (response.status === 404) {
        await response.body?.cancel()
        return undefined
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new CatalystHttpError(
          response.status,
          `The Catalyst could not serve the staged entity file (status ${response.status})`,
          undefined,
          response.headers.get('retry-after') ?? undefined
        )
      }
      return readEntityFile(response)
    })
  }

  return {
    validateAuthChain,
    uploadToCatalyst,
    getStagedEntityFile
  }
}
