# Security Specification — Matn Firestore Rules

## Data Invariants
1. **Strict Single-Owner Isolation**: Every document lives under `/users/{userId}` and carries `ownerId == userId == request.auth.uid`.
2. **Email Verification Required**: Every read and write requires `request.auth != null && request.auth.token.email_verified == true`.
3. **Master Gate Parent Existence**: Subcollection creates require the parent `/users/{userId}` document to exist; chat message creates additionally require `/users/{userId}/chat_threads/{threadId}` to exist.
4. **No Shadow Fields**: Creates enforce exact allowed/required keys (`keys().hasAll(...) && keys().hasOnly(...)`). Updates enforce `affectedKeys().hasOnly(...)`.
5. **Immutable Ownership & Creation Time**: `ownerId` and `createdAt` cannot change after creation; `createdAt`/`updatedAt` must equal `request.time`.
6. **Bounded Strings, Numbers, and Arrays**: Every string and array enforces `.size()` limits; array fields validate element type at index 0 when non-empty.
7. **ID Poisoning Guard**: Single-document operations validate every path variable with `isValidId()` (`^[a-zA-Z0-9_\-]+$`, `size <= 128`).
8. **No Blanket Reads**: `list` rules explicitly assert `isOwner(userId) && existing().ownerId == request.auth.uid`.

## Dirty Dozen Adversarial Payloads (Must All Be Denied)
1. **Unauthenticated profile read**: GET `/users/alice` with `auth == null`.
2. **Unverified email write**: CREATE `/users/alice` with `email_verified: false`.
3. **Cross-user textbook read**: GET `/users/alice/textbooks/tb1` as `bob`.
4. **Identity spoofing on create**: CREATE `/users/alice/textbooks/tb1` with `ownerId: "bob"`.
5. **Shadow field injection**: CREATE `/users/alice/state_items/s1` with extra `isAdmin: true`.
6. **Owner reassignment on update**: UPDATE `/users/alice/textbooks/tb1` changing `ownerId`.
7. **Client-forged createdAt**: CREATE `/users/alice/textbooks/tb1` with past/future `createdAt != request.time`.
8. **Mutating createdAt on update**: UPDATE `/users/alice/textbooks/tb1` changing `createdAt`.
9. **Oversized string poisoning**: CREATE `/users/alice/state_items/s1` with `text` length `601`.
10. **Oversized / invalid tag array**: CREATE `/users/alice/textbooks/tb1` with `domainTags: [123]` or `21` items.
11. **ID poisoning**: CREATE `/users/alice/textbooks/bad$id` with invalid characters.
12. **Orphaned chat message**: CREATE `/users/alice/chat_threads/missing_thread/messages/m1` when parent thread does not exist.
