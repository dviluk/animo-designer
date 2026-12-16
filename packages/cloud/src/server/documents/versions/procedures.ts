import { versionsContract } from '#cloud/contract'
import { versionTokenRoutes } from '#cloud/server/api/tokens'
import { documentErrors } from '#cloud/server/documents/procedures'
import { grantReach, type SignedInProcedureContext } from '#cloud/server/tokens'
import { ORPCError } from '@orpc/client'
import { implement } from '@orpc/server'

import { VersionUnchangedError, type DocumentVersionService } from './service'

/** Answers naming a state a named version already names with its code. */
async function versionErrors<T>(options: { next: () => Promise<T> }): Promise<T> {
  try {
    return await options.next()
  } catch (error) {
    if (error instanceof VersionUnchangedError) {
      throw new ORPCError('version_unchanged', { cause: error })
    }
    throw error
  }
}

/** A document's version history, as the contract describes it, for the signed-in actor. */
export function createDocumentVersionProcedures(service: DocumentVersionService) {
  const versions = implement(versionsContract)
    .$context<SignedInProcedureContext>()
    .use(grantReach(versionTokenRoutes))
    .use(documentErrors)
    .use(versionErrors)
  return versions.router({
    list: versions.list.handler(async ({ context, input }) =>
      service.list(context.actor.userId, input.params.documentId, input.query)
    ),
    save: versions.save.handler(async ({ context, input }) => ({
      version: await service.save(context.actor.userId, input.params.documentId, input.body)
    })),
    update: versions.update.handler(async ({ context, input }) => ({
      version: await service.update(
        context.actor.userId,
        input.params.documentId,
        input.params.versionId,
        input.body
      )
    })),
    download: versions.download.handler(async ({ context, input }) =>
      service.download(context.actor.userId, input.params.documentId, input.params.versionId)
    ),
    restore: versions.restore.handler(async ({ context, input }) =>
      service.restore(context.actor.userId, input.params.documentId, input.params.versionId)
    ),
    duplicate: versions.duplicate.handler(async ({ context, input }) => ({
      document: await service.duplicate(
        context.actor.userId,
        input.params.documentId,
        input.params.versionId,
        input.body
      )
    }))
  })
}
