# Handover Notes: [STORY-206] Dismantle Enhanced Gear to Get the Crafting Dust Back (/dismantle)

<!--
Append-only log. Add new entries at the bottom. Never delete earlier entries.
Entry types: GROOMING (coordinator), PROGRESS (worker), REVIEW (coordinator), FLAG (any agent, about this ticket).
See docs/kanban/protocol.md section 6.
-->

---

## GROOMING · 2026-11-28T13:30:00Z · claude-code/opus

**Approach**
1. Service first. In `EnhancementService` (`packages/services/src/waifu-tcg/equipment/enhancement-service.ts`) add `GEAR_DISMANTLE_DUST_REFUND_RATE = 1`, `getDismantleRefund(rarity, level)` and `dismantle(userId, userItemId)`. Put the result type (`GearDismantleResult`) in `equipment/types.ts` next to `EnhancementResult`.
2. The refund is the dust the piece's levels cost: `sum(getEnhancementCost(rarity, l).dustCost for l = 0 .. level-1)`. Each step rounds on its own (`Math.round(targetLevel * 25 * multiplier)`), so sum the rounded steps, do not round a closed formula. Checked: RARE (x1.5) +1..+3 = 38 + 75 + 113 = 226; MYTHIC (x8) +1..+10 = 200 * 55 = 11000.
3. `dismantle` runs in `inventoryRepo.inUserTransaction(userId, (tx) => ...)`. Re-read the row with `findById(id, tx)`, validate, `delete(id, tx)`, then grant the dust with `ItemGrantService.grant(userId, CRAFTING_DUST_CODE, refund, 'DISMANTLE_GEAR', tx)` (the service already holds `this.grants`). Return the new balance from `countOwned(userId, CRAFTING_DUST_CODE, tx)`.
4. Command `apps/bot/src/commands/tcg/dismantle.command.ts`, `createDismantleCommand(services)`, exported from `commands/tcg/index.ts` and registered in `registerBotCommands` (`apps/bot/src/command-set.ts`, Waifu TCG block, after `createCraftCommand`). Global scope: do not add it to `GUILD_SCOPED`. One optional STRING option `id`; read it as `ctx.options.getString('id') ?? rawArgs[0]` (`ctx.options.getRawArgs?.()`), the way `handleEnhance` in item.command.ts reads ids, so slash and prefix share one path.
5. Menu: copy the collector pattern of `openCraftMenu` (`apps/bot/src/commands/tcg/craft-menu.ts:250`): reply, fetch the message, `createMessageComponentCollector({ time: 180_000 })`, refuse other users ephemerally, `interaction.update` with a rebuilt view, strip components on end. Keep the view builder pure and exported (like `buildCraftMenuView`) so tests need no Discord I/O. Use custom ids with a `dismantle:` prefix. Category select: All plus `ALL_GEAR_SLOTS` (exported from `@ririko/services`). Gear list from `services.userInventoryItemRepo.findByUser(userId, { state: 'IDLE' })` filtered to `equippedToCardId == null`, `enhancementLevel > 0`, and an item definition of type EQUIPMENT or ACCESSORY (`services.gameItemRepo.findById`), sorted by refund descending.
6. Docs and guide text as listed in acceptance. `docs/commands.md` TCG table is at section 7.8 (row format `| /cmd | aliases | what | who |`). Player guide section 5.3 (Enhancing) ends at "Run `/item action:enhance id:<item>`..." around line 196, and the command table is around line 452.

**Relevant code**
- `enhancement-service.ts:118` `getEnhancementCost`: per-level dust and credit cost; returns 0/0 at max level.
- `enhancement-service.ts:149` `enhance`: the validation style to mirror (owner check, type check), with `DatabaseError` messages players see.
- `item-grant.service.ts` `ItemGrantService.grant/countOwned`: dust is a stackable MATERIAL; grant merges into the IDLE stack. Both take a `tx`.
- `packages/database/src/repositories/tcg-item.repository.ts` `UserInventoryItemRepository.inUserTransaction`, `findById`, `findByUser`, `delete`: all accept `tx`.
- Inventory row fields: `enhancementLevel`, `equippedToCardId`, `slot`, `state` (`IDLE`, `EQUIPPED`, `IN_MARKET` are used).
- `craft-menu.ts` `buildCraftMenuView`/`openCraftMenu`: menu and pagination (25 per page) pattern. `gear-menu.ts` `formatStats` formats stats if the detail view shows them (import only, do not edit gear-menu.ts).
- Tests: `packages/services/src/waifu-tcg/__tests__/equipment-and-enhancement.test.ts` builds an in-memory SQLite DB with `game_items` and `user_inventory_items` and seeds `CANONICAL_ITEMS`; reuse that setup in the new `gear-dismantle.test.ts`. `apps/bot/src/commands/tcg/__tests__/craft-menu.test.ts` shows how to test a pure view; `energy.command.test.ts` shows a mocked `CommandContext`.

**Pitfalls**
- Only enhancement raises `enhancementLevel` (grants always write 0), so a 100% dust refund cannot mint dust from nothing. Credits are never refunded; that keeps enhance-then-dismantle a net cost.
- Re-read and validate inside the transaction, so a double press of Dismantle or Confirm cannot refund twice. A test should dismantle the same row twice and see the second call refused.
- Discord limits: select option label and description 100 chars, 25 options per select, 5 action rows. Category select + gear select + pager row + action row = 4.
- `exactOptionalPropertyTypes` is on: do not pass `undefined` into optional fields without `| undefined` in the type.
- The prefix path has no `getString('id')` value; fall back to `rawArgs[0]`.

**Out of scope**
- `item.command.ts`, `gear-menu.ts`, `packages/services/src/economy` and any stamina/energy renaming: STORY-207 (another thread) is revamping /items and /inventory at the same time. Do not add a Dismantle button to those menus here.
- Dismantling +0 gear, refunding credits, card dismantling (`/card action:dismantle` stays as it is).

---

## PROGRESS · 2026-11-28T13:33:00Z · claude-large (claude-opus-5-5) · REVIEW

**Files changed**
- `packages/services/src/waifu-tcg/equipment/types.ts`: new `GearDismantleResult` (userItemId, itemName, rarity, subtype, previousLevel, dustRefunded, dustBalance).
- `packages/services/src/waifu-tcg/equipment/enhancement-service.ts`: `GEAR_DISMANTLE_DUST_REFUND_RATE = 1`, `GEAR_DISMANTLE_SOURCE = 'DISMANTLE_GEAR'`, pure exported `gearDismantleBlocker(invItem, itemDef)` (player-facing refusal or null), `EnhancementService.getDismantleRefund(rarity, level)` and `EnhancementService.dismantle(userId, userItemId)`.
- `packages/services/src/waifu-tcg/__tests__/gear-dismantle.test.ts` (new): 13 tests on in-memory SQLite.
- `apps/bot/src/commands/tcg/dismantle.command.ts` (new): `createDismantleCommand`, pure `buildDismantleMenuView` / `buildDismantleConfirmView` / `formatDismantleDetail` / `formatDismantleNotice` / `clampDismantlePage`, `loadDismantleCandidates`, `loadDismantleMenuState`, `openDismantleMenu`, `confirmDismantle`.
- `apps/bot/src/commands/tcg/__tests__/dismantle.command.test.ts` (new): 18 tests (pure views + collector flows against a real in-memory DB).
- `apps/bot/src/commands/tcg/index.ts`: exports the new command.
- `apps/bot/src/command-set.ts`: `createDismantleCommand(services)` registered right after `createCraftCommand` in the Waifu TCG block.
- `apps/bot/src/command-set.test.ts`: new test that `dismantle` is in the global payloads with aliases `salvage`, `scrap`. `GUILD_SCOPED` is unchanged (global command).
- `apps/bot/src/commands/tcg/info.command.ts`: gear topic (enhancement section) and crafting topic ("Getting Crafting Dust") mention `/dismantle`.
- `docs/commands.md` (7.8 table row), `docs/tcg-player-guide.md` ("Dismantle Gear" sub-heading under 5.3 Enhance, dust sources line in 5.4, quick-reference row), `docs/waifu-tcg.md` (4.2 player commands paragraph).
- No files outside `context.files`.

**Verification**
- `pnpm test:file-coverage apps/bot/src/commands/tcg/dismantle.command.ts`: pass. Statements 99.39%, branches 95.72%, functions 100%, lines 100%.
- `pnpm vitest run apps/bot/src/commands/tcg packages/services/src/waifu-tcg apps/bot/src/command-set.test.ts`: 58 files, 592 passed, 3 skipped (pre-existing skips).
- `pnpm typecheck`, `pnpm lint --quiet`, `pnpm format:check`: pass.
- `pnpm docs:build`: pass (Docusaurus "Generated static files"). It rewrites `website/src/data/commands.json`, which is git-ignored.
- Environment note: the checkout had no built `dist/` for workspace packages, so vitest could not resolve `@ririko/database` at first. I ran `pnpm build` (`tsc -b`) once before testing. CI builds the same way.
- No commit, no push. Branch `claude/project-thread-sxmgzw`.

**Acceptance**
1. `getDismantleRefund` sums `getEnhancementCost(rarity, l).dustCost` for l = 0..level-1 (rounded per step) times the rate; level clamped to 0..10 (`Math.trunc` too). Tests: RARE +3 = 38 + 75 + 113 = 226, MYTHIC +10 = 11000, +0 = 0, negative and >10 clamp.
2. `dismantle` runs inside `inventoryRepo.inUserTransaction`: `findById(id, tx)`, item def `findById(itemId, tx)`, `delete(id, tx)`, `grants.grant(userId, CRAFTING_DUST_CODE, refund, 'DISMANTLE_GEAR', tx)`, balance from `countOwned(..., tx)`. Returns item name, rarity, previous level, dust refunded and new balance (plus id and slot). A missing dust catalog row throws, which rolls the delete back.
3. Refusals, each tested with "nothing changed": missing row, other owner, not EQUIPMENT/ACCESSORY, +0, equipped (`equippedToCardId` set, or state EQUIPPED; the message names `/card action:unequip-gear item_id:<id>` and `/loadout`), non-IDLE state (IN_MARKET). A second dismantle of the same row is refused and the balance does not rise twice.
4. Global `dismantle`, aliases `salvage`, `scrap`, one optional STRING `id`. Slash reads `getString('id')`, prefix falls back to `getRawArgs()[0]`; both go through the same path. Not guild-only. Tested in both command-set.test.ts and the command test.
5. No id: menu owned by the caller, collector 180 s, category select (All + 6 slots), gear select (IDLE, unequipped, +1 or higher, EQUIPMENT/ACCESSORY, largest refund first) with level and refund, 25 per page with Prev/Next, detail of the selected piece (name, rarity, slot, +level, scaled stats, refund, current dust and dust after), red (Danger) Dismantle button, Close. Success notice and list refresh after a dismantle. Other users get an ephemeral refusal. Empty list text says there is no enhanced gear and how to enhance (`/loadout` Enhance button).
6. With an id: same detail with Confirm (Danger) and Cancel; nothing is destroyed until Confirm. Invalid or ineligible id replies with the refusal message. Cancel, other-user, timeout and "changed in the meantime" are tested.
7. Views are pure exported functions tested without Discord I/O; file-coverage passes.
8. Docs and info text as listed above.

**Decisions & gotchas**
- The menu does not pre-select a piece. Dismantle stays disabled until the player picks one, so one stray click cannot destroy gear (craft-menu pre-selects index 0; here that would be destructive).
- The eligibility check is one pure function, `gearDismantleBlocker`, shared by the service (inside the transaction), the menu list filter and the by-id reply, so the three never disagree.
- Prev/Next clear the selection, so the detail never shows a piece from another page.
- The bot's "how to enhance" line names only `/loadout`, not `/item action:enhance`, because STORY-207 is reworking `/item`. The player guide still has the existing `/item action:enhance` lines, which I did not change.

**FLAGs**
- None targeted this ticket. STORY-207 is not on the board yet, so I did not create a note for it. For the coordinator, when grooming STORY-207: `docs/tcg-player-guide.md` now has a "Dismantle Gear" sub-heading under 5.3 Enhance and a `/dismantle` quick-reference row next to `/item action:enhance`. `info.command.ts` gear and crafting topics mention `/dismantle`. If STORY-207 renames `/item` or adds a Dismantle button to the /items menu, it should call `services.enhancementService.dismantle` and `gearDismantleBlocker` and not reimplement them.

**New CodeGraph queries**
- None (no `.codegraph/` directory; started from `context.files`).

**Next steps**
- Coordinator review. Story completes on DONE: ask the user before committing.

---

## REVIEW · 2026-11-28T14:05:00Z · claude-code/opus · DONE

**verify_cmd rerun**
- Pass. `test:file-coverage` for `dismantle.command.ts` passes the thresholds; vitest 12 files / 68 tests (coverage run) and 58 files / 592 passed, 3 skipped (pre-existing); typecheck, lint, format:check and docs:build pass.

**Acceptance**
- [x] `getDismantleRefund` sums the per-level dust costs times `GEAR_DISMANTLE_DUST_REFUND_RATE = 1`, clamped; tests check RARE +3 = 226 and MYTHIC +10 = 11000.
- [x] `dismantle` re-reads, deletes and grants dust (`DISMANTLE_GEAR`) inside `inUserTransaction`, and returns name, rarity, previous level, refund and new balance.
- [x] Refusals for missing/foreign row, non-gear, +0, equipped, non-IDLE, via `gearDismantleBlocker`; SQLite tests cover each plus a double dismantle.
- [x] Global `dismantle` command (aliases `salvage`, `scrap`) registered after `/craft`; not in GUILD_SCOPED; command-set test asserts it is global.
- [x] No-id menu: category select, gear select paginated at 25, detail, Dismantle and Close, owner-only, empty-state text.
- [x] With an id: Confirm/Cancel before anything is destroyed; ineligible ids get the refusal.
- [x] Pure view builders, tested without Discord I/O.
- [x] docs/commands.md, docs/tcg-player-guide.md, docs/waifu-tcg.md and info.command.ts mention `/dismantle`.

**Worker tier**
- claude-large on Opus, matching the `large` tier.
