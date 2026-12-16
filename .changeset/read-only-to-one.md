---
"@thomasfosterau/effect-jsonapi": minor
---

To-one relationships (`Relationship.one`, `optional` and `toOne`) are now read-only unless declared `writable: true`. A read-only to-one is left out of the create and update payloads (a client naming it gets a 400 at that member), out of the atomic relationship operations, and `Group.resource` generates no `PATCH /<type>/:id/relationships/<name>` for it. To-one relationships are usually foreign keys, and often ones that decide access (an owner, a tenant), so letting any client move them is now an explicit choice. To-many relationships are unchanged.

To migrate, add `writable: true` to every to-one relationship clients set: `author: Relationship.one(() => Person, { writable: true })`. A recursive definition's type annotation names the policy as the last parameter: `Relationship.one<Article, false, never, typeof Document.AnyMeta, false, Relationship.Inline>`. Keep a relationship the server sets (an author from the session, say) read-only and set it in the handler.
