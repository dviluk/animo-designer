import type { ExpressionBuilder, Kysely } from 'kysely'
import * as v from 'valibot'

import type { CloudDatabase } from './tables'

/**
 * `user.id` as text, the form every other table keeps account IDs in, such as a document's
 * `createdBy`, so the two can be compared.
 */
export function userIdText(expression: ExpressionBuilder<CloudDatabase, 'user'>) {
  return expression.cast<string>(expression.ref('user.id'), 'text')
}

/** Whether the user row in scope is banned, by a ban that has not run out. */
export function isBannedNow(expression: ExpressionBuilder<CloudDatabase, 'user'>) {
  return expression.and([
    expression('user.banned', '=', true),
    expression.or([
      expression('user.banExpires', 'is', null),
      expression('user.banExpires', '>', new Date())
    ])
  ])
}

/** An account ID as the user table keys it; other IDs, such as an old `createdBy`, name no account. */
const accountIdSchema = v.pipe(v.string(), v.uuid())

/**
 * Whether any of these people is banned, for a ban that has not run out. The IDs are matched as the
 * user table keys them, so the lookup uses its index.
 */
export async function anyBanned(
  database: Kysely<CloudDatabase>,
  userIds: string[]
): Promise<boolean> {
  const accounts = userIds.filter((id) => v.is(accountIdSchema, id))
  if (accounts.length === 0) return false
  const banned = await database
    .selectFrom('user')
    .select('id')
    .where('id', 'in', accounts)
    .where(isBannedNow)
    .executeTakeFirst()
  return banned !== undefined
}
