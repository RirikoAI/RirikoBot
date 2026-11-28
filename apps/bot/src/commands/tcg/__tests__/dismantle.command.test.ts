import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { MessageFlags, type EmbedBuilder } from 'discord.js';
import {
  createDatabaseClient,
  GameItemRepository,
  UserInventoryItemRepository,
  type DatabaseClient,
  type GameItem,
  type UserInventoryItem,
} from '@ririko/database';
import { CANONICAL_ITEMS, CRAFTING_DUST_CODE, EnhancementService } from '@ririko/services';
import { CommandCategory, type CommandContext } from '@ririko/discord';
import {
  DISMANTLE_PAGE_SIZE,
  buildDismantleConfirmView,
  buildDismantleMenuView,
  clampDismantlePage,
  createDismantleCommand,
  loadDismantleCandidates,
  loadDismantleMenuState,
  type DismantleCandidate,
  type DismantleMenuState,
} from '../dismantle.command.js';
import type { BotServices } from '../../../services.js';

const OWNER = 'owner-1';

/* ---------- pure view helpers ---------- */

function fakeCandidate(n: number, overrides: Partial<GameItem> = {}): DismantleCandidate {
  return {
    inventoryItem: {
      id: `inv-${n}`,
      userId: OWNER,
      itemId: `item-${n}`,
      quantity: 1,
      enhancementLevel: (n % 10) + 1,
      equippedToCardId: null,
      slot: 'NONE',
      state: 'IDLE',
      obtainedFrom: 'TEST',
    } as unknown as UserInventoryItem,
    item: {
      id: `item-${n}`,
      code: `CODE_${n}`,
      name: `Blade ${n}`,
      type: 'EQUIPMENT',
      subtype: 'WEAPON',
      rarity: 'RARE',
      ...overrides,
    } as unknown as GameItem,
    refund: 100 + n,
    stats: { attack: 10 + n },
  };
}

function state(overrides: Partial<DismantleMenuState> = {}): DismantleMenuState {
  const all = overrides.allCandidates ?? [fakeCandidate(1), fakeCandidate(2)];
  return {
    category: 'ALL',
    allCandidates: all,
    candidates: overrides.candidates ?? all,
    page: 0,
    dust: 50,
    ...overrides,
  };
}

function json(components: Array<{ toJSON(): unknown }>) {
  return components.map((row) => row.toJSON()) as Array<{
    components: Array<Record<string, unknown>>;
  }>;
}

function description(embed: EmbedBuilder): string {
  return embed.toJSON().description ?? '';
}

describe('buildDismantleMenuView (STORY-206)', () => {
  it('explains how to enhance when there is no enhanced gear at all', () => {
    const view = buildDismantleMenuView(state({ allCandidates: [], candidates: [] }));
    expect(description(view.embed)).toMatch(/no enhanced gear to dismantle/);
    expect(description(view.embed)).toMatch(/Enhance\*\* button in `\/loadout`/);
    const rows = json(view.components);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.components[0]!.custom_id).toBe('dismantle:category');
    const options = rows[0]!.components[0]!.options as Array<{ value: string }>;
    expect(options.map((o) => o.value)).toEqual([
      'ALL',
      'WEAPON',
      'ARMOR',
      'RELIC',
      'RING',
      'AMULET',
      'TALISMAN',
    ]);
    const [dismantle, close] = rows[1]!.components;
    expect(dismantle!.custom_id).toBe('dismantle:dismantle');
    expect(dismantle!.disabled).toBe(true);
    expect(close!.custom_id).toBe('dismantle:close');
  });

  it('says when one category is empty', () => {
    const view = buildDismantleMenuView(state({ category: 'RING', candidates: [] }));
    expect(description(view.embed)).toMatch(/No enhanced gear in this category/);
    expect(view.embed.toJSON().title).toMatch(/Ring/);
  });

  it('lists gear and prompts for a pick before enabling Dismantle', () => {
    const view = buildDismantleMenuView(state({ notice: 'hello' }));
    const text = description(view.embed);
    expect(text.startsWith('hello')).toBe(true);
    expect(text).toMatch(/Blade 1\*\* \+2 \[RARE · Weapon\] — 🧪 101 Dust/);
    expect(text).toMatch(/Choose a piece below/);
    const rows = json(view.components);
    expect(rows).toHaveLength(3);
    const select = rows[1]!.components[0]!;
    expect(select.custom_id).toBe('dismantle:select');
    expect(select.options).toEqual([
      expect.objectContaining({
        label: 'Blade 1 +2',
        value: 'inv-1',
        description: 'RARE Weapon · refunds 101 Dust',
      }),
      expect.objectContaining({ label: 'Blade 2 +3', value: 'inv-2' }),
    ]);
    expect(rows[2]!.components[0]!.disabled).toBe(true);
    expect(view.embed.toJSON().footer?.text).toMatch(/Crafting Dust: 50/);
  });

  it('shows the selected piece in detail with a red Dismantle button', () => {
    const view = buildDismantleMenuView(state({ selectedId: 'inv-2' }));
    const text = description(view.embed);
    expect(text).toMatch(/👉 ⚔️ \*\*Blade 2/);
    expect(text).toMatch(/🎯 \*\*Blade 2\*\* \+3/);
    expect(text).toMatch(/Rarity: \*\*RARE\*\* · Slot: \*\*Weapon\*\* · ID: `inv-2`/);
    expect(text).toMatch(/Stats: ATK \+12|Stats: .*12/);
    expect(text).toMatch(/Dust refund: \*\*102\*\* \(you have 50, 152 after\)/);
    expect(text).toMatch(/Credits spent on enhancing are not refunded/);
    const rows = json(view.components);
    const dismantle = rows[2]!.components[0]!;
    expect(dismantle.disabled).toBe(false);
    expect(dismantle.style).toBe(4); // ButtonStyle.Danger
    expect(dismantle.label).toBe('♻️ Dismantle (+102 dust)');
  });

  it('uses the accessory icon and falls back to the raw subtype', () => {
    const ring = fakeCandidate(3, { type: 'ACCESSORY', subtype: 'ODDITY' });
    const view = buildDismantleMenuView(state({ allCandidates: [ring], candidates: [ring] }));
    expect(description(view.embed)).toMatch(/💍 \*\*Blade 3\*\* \+4 \[RARE · ODDITY\]/);
  });

  it('paginates at 25 with Prev/Next buttons', () => {
    const many = Array.from({ length: 30 }, (_, i) => fakeCandidate(i));
    const first = json(
      buildDismantleMenuView(state({ allCandidates: many, candidates: many })).components,
    );
    expect(first).toHaveLength(4);
    expect((first[1]!.components[0]!.options as unknown[]).length).toBe(DISMANTLE_PAGE_SIZE);
    const [prev, info, next] = first[2]!.components;
    expect(prev!.custom_id).toBe('dismantle:prev');
    expect(prev!.disabled).toBe(true);
    expect(info!.label).toBe('Page 1 / 2');
    expect(next!.disabled).toBe(false);

    const lastView = buildDismantleMenuView(
      state({ allCandidates: many, candidates: many, page: 9 }),
    );
    expect(description(lastView.embed)).toMatch(/Showing 26–30 of 30 \(Page 2\/2\)/);
    const last = json(lastView.components);
    expect((last[1]!.components[0]!.options as unknown[]).length).toBe(5);
    expect(last[1]!.components[0]!.placeholder).toMatch(/Page 2\/2/);
    expect(last[2]!.components[0]!.disabled).toBe(false);
    expect(last[2]!.components[2]!.disabled).toBe(true);
  });

  it('clamps pages', () => {
    expect(clampDismantlePage(-3, 10)).toBe(0);
    expect(clampDismantlePage(5, 0)).toBe(0);
    expect(clampDismantlePage(5, 26)).toBe(1);
  });

  it('builds a Confirm/Cancel view', () => {
    const view = buildDismantleConfirmView(fakeCandidate(4), 10);
    expect(description(view.embed)).toMatch(/Nothing is destroyed until you press \*\*Confirm\*\*/);
    const [confirm, cancel] = json(view.components)[0]!.components;
    expect(confirm!.custom_id).toBe('dismantle:confirm');
    expect(confirm!.label).toBe('Confirm (+104 dust)');
    expect(cancel!.custom_id).toBe('dismantle:cancel');
  });
});

/* ---------- Discord flow against a real in-memory database ---------- */

function fakeMessage() {
  const collector = Object.assign(new EventEmitter(), {
    stop: vi.fn((reason?: string) => {
      collector.emit('end', [], reason ?? 'user');
    }),
  });
  const message = {
    edit: vi.fn().mockResolvedValue(undefined),
    createMessageComponentCollector: vi.fn(() => collector),
  };
  return { message, collector };
}

function interaction(
  customId: string,
  kind: 'button' | 'select',
  values: string[] = [],
  userId = OWNER,
) {
  return {
    customId,
    user: { id: userId },
    values,
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
  };
}

describe('/dismantle command (STORY-206)', () => {
  let db: DatabaseClient;
  let itemRepo: GameItemRepository;
  let inventoryRepo: UserInventoryItemRepository;
  let enhancement: EnhancementService;
  let services: BotServices;
  let reply: ReturnType<typeof vi.fn>;
  let message: ReturnType<typeof fakeMessage>['message'];
  let collector: ReturnType<typeof fakeMessage>['collector'];

  const collect = (i: unknown) =>
    (collector.listeners('collect')[0] as (x: unknown) => Promise<void>)(i);

  async function give(
    code: string,
    fields: Partial<
      Pick<UserInventoryItem, 'enhancementLevel' | 'equippedToCardId' | 'state'>
    > = {},
    userId = OWNER,
  ): Promise<UserInventoryItem> {
    const def = await itemRepo.findByCode(code);
    return inventoryRepo.create({
      userId,
      itemId: def!.id,
      quantity: 1,
      enhancementLevel: fields.enhancementLevel ?? 0,
      equippedToCardId: fields.equippedToCardId ?? null,
      slot: 'NONE',
      state: fields.state ?? 'IDLE',
      obtainedFrom: 'TEST',
    });
  }

  function ctx(source: 'slash' | 'prefix', id: string | null, rawArgs: string[] = []) {
    return {
      source,
      user: { id: OWNER, username: 'Owner' },
      guild: null,
      guildId: null,
      options: { getString: () => id, getRawArgs: () => rawArgs },
      reply,
    } as unknown as CommandContext;
  }

  function lastUpdate(i: ReturnType<typeof interaction>) {
    const payload = i.update.mock.calls.at(-1)![0] as {
      embeds?: EmbedBuilder[];
      components: Array<{ toJSON(): unknown }>;
    };
    return {
      text: payload.embeds ? description(payload.embeds[0]!) : '',
      title: payload.embeds?.[0]?.toJSON().title ?? '',
      rows: json(payload.components),
    };
  }

  beforeEach(async () => {
    db = await createDatabaseClient({ dialect: 'sqlite', url: ':memory:', autoMigrate: true });
    itemRepo = new GameItemRepository(db);
    inventoryRepo = new UserInventoryItemRepository(db);
    for (const item of CANONICAL_ITEMS) {
      if (!(await itemRepo.findByCode(item.code))) await itemRepo.create(item);
    }
    enhancement = new EnhancementService(itemRepo, inventoryRepo);
    services = {
      gameItemRepo: itemRepo,
      userInventoryItemRepo: inventoryRepo,
      enhancementService: enhancement,
    } as unknown as BotServices;
    ({ message, collector } = fakeMessage());
    reply = vi.fn().mockResolvedValue({ fetch: vi.fn().mockResolvedValue(message) });
  });

  afterEach(async () => {
    await db.close();
  });

  it('is a global TCG command with salvage and scrap aliases and one optional id', () => {
    const { metadata } = createDismantleCommand(services);
    expect(metadata.name).toBe('dismantle');
    expect(metadata.category).toBe(CommandCategory.TCG);
    expect(metadata.aliases).toEqual(['salvage', 'scrap']);
    expect(metadata.isGuildOnly).toBeUndefined();
    expect(metadata.registrationScope).toBeUndefined();
    expect(metadata.options).toEqual([
      expect.objectContaining({ name: 'id', type: 'STRING', required: false }),
    ]);
  });

  it('lists only idle, unequipped, enhanced gear, largest refund first', async () => {
    const katana = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 }); // RARE 226
    const lance = await give('WEAPON_SOLAR_LANCE', { enhancementLevel: 3 }); // SUPER_RARE 300
    await give('WEAPON_NOVICE_BLADE'); // +0
    await give('RING_BLAZING_SUN', { enhancementLevel: 2, equippedToCardId: 'card-1' });
    await give('ARMOR_MAGMA_MAIL', { enhancementLevel: 2, state: 'IN_MARKET' });
    await give('POTION_MINOR_HP', { enhancementLevel: 2 });
    await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 5 }, 'someone-else');

    const list = await loadDismantleCandidates(services, OWNER);
    expect(list.map((c) => [c.inventoryItem.id, c.refund])).toEqual([
      [lance.id, 300],
      [katana.id, 226],
    ]);

    const rings = await loadDismantleMenuState(services, OWNER, 'RING', lance.id, 4);
    expect(rings.candidates).toEqual([]);
    expect(rings.allCandidates).toHaveLength(2);
    expect(rings.selectedId).toBeUndefined();
    expect(rings.page).toBe(0);
  });

  it('opens the menu with no id (slash) and dismantles the picked piece', async () => {
    const dust = await itemRepo.findByCode(CRAFTING_DUST_CODE);
    await inventoryRepo.create({ userId: OWNER, itemId: dust!.id, quantity: 10 });
    const katana = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 });
    const ring = await give('RING_BLAZING_SUN', { enhancementLevel: 1 });

    await createDismantleCommand(services).execute(ctx('slash', null));

    expect(message.createMessageComponentCollector).toHaveBeenCalledWith({ time: 180_000 });
    const first = reply.mock.calls[0]![0] as { embeds: EmbedBuilder[] };
    expect(description(first.embeds[0]!)).toMatch(/Choose a piece below/);

    const intruder = interaction('dismantle:dismantle', 'button', [], 'intruder');
    await collect(intruder);
    expect(intruder.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(intruder.update).not.toHaveBeenCalled();

    const pickRings = interaction('dismantle:category', 'select', ['RING']);
    await collect(pickRings);
    expect(lastUpdate(pickRings).title).toMatch(/Ring/);
    expect(lastUpdate(pickRings).text).toMatch(/Blazing|Ring|\+1/);
    expect(lastUpdate(pickRings).text).not.toMatch(/Katana/i);

    const bogus = interaction('dismantle:category', 'select', ['NOPE']);
    await collect(bogus);
    expect(lastUpdate(bogus).title).toMatch(/Ring/);

    const pickAll = interaction('dismantle:category', 'select', ['ALL']);
    await collect(pickAll);

    const pick = interaction('dismantle:select', 'select', [katana.id]);
    await collect(pick);
    expect(lastUpdate(pick).text).toMatch(/Dust refund: \*\*226\*\* \(you have 10, 236 after\)/);

    const go = interaction('dismantle:dismantle', 'button');
    await collect(go);
    const after = lastUpdate(go);
    expect(after.text).toMatch(
      /✅ Dismantled \*\*.+\*\* \+3 \[RARE\] and got back \*\*226\*\* Crafting Dust \(now 236\)/,
    );
    expect(after.text).toMatch(/Choose a piece below/);
    expect(after.rows[1]!.components[0]!.options).toHaveLength(1);
    expect(await inventoryRepo.findById(katana.id)).toBeNull();
    expect(await enhancement.getDustBalance(OWNER)).toBe(236);

    // Dismantle with nothing selected does nothing.
    const idle = interaction('dismantle:dismantle', 'button');
    await collect(idle);
    expect(await inventoryRepo.findById(ring.id)).not.toBeNull();

    // The piece is equipped elsewhere between pick and press: refused, nothing destroyed.
    const pickRing = interaction('dismantle:select', 'select', [ring.id]);
    await collect(pickRing);
    await inventoryRepo.update(ring.id, { equippedToCardId: 'card-9', state: 'EQUIPPED' });
    const refused = interaction('dismantle:dismantle', 'button');
    await collect(refused);
    expect(lastUpdate(refused).text).toMatch(/❌ \*\*Dismantle failed\*\*: .*Unequip it first/);
    expect(await inventoryRepo.findById(ring.id)).not.toBeNull();
    expect(lastUpdate(refused).text).toMatch(/no enhanced gear to dismantle/);

    const close = interaction('dismantle:close', 'button');
    await collect(close);
    expect(collector.stop).toHaveBeenCalledWith('closed');
    expect(close.update).toHaveBeenCalledWith({ components: [] });
    expect(message.edit).not.toHaveBeenCalled();
  });

  it('pages with Prev/Next and strips the buttons on timeout', async () => {
    for (let i = 0; i < 27; i++) await give('WEAPON_NOVICE_BLADE', { enhancementLevel: 1 });
    await createDismantleCommand(services).execute(ctx('prefix', null, []));

    const next = interaction('dismantle:next', 'button');
    await collect(next);
    expect(lastUpdate(next).text).toMatch(/Showing 26–27 of 27/);

    const pickOnPage2 = interaction('dismantle:select', 'select', [
      (await loadDismantleCandidates(services, OWNER))[26]!.inventoryItem.id,
    ]);
    await collect(pickOnPage2);
    expect(lastUpdate(pickOnPage2).text).toMatch(/Page 2\/2/);

    const prev = interaction('dismantle:prev', 'button');
    await collect(prev);
    expect(lastUpdate(prev).text).toMatch(/Showing 1–25 of 27/);

    collector.emit('end', [], 'time');
    expect(message.edit).toHaveBeenCalledWith({ components: [] });
  });

  it('stops after the first reply when Discord gives no message to collect from', async () => {
    reply.mockResolvedValueOnce(undefined);
    await createDismantleCommand(services).execute(ctx('slash', null));
    expect(message.createMessageComponentCollector).not.toHaveBeenCalled();
  });

  it('refuses an unknown id, a piece owned by someone else and an ineligible piece', async () => {
    const theirs = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 2 }, 'someone-else');
    const plain = await give('WEAPON_NOVICE_BLADE');
    const equipped = await give('WEAPON_OBSIDIAN_KATANA', {
      enhancementLevel: 2,
      equippedToCardId: 'card-1',
      state: 'EQUIPPED',
    });
    const command = createDismantleCommand(services);

    await command.execute(ctx('slash', 'missing'));
    await command.execute(ctx('slash', theirs.id));
    await command.execute(ctx('prefix', null, [plain.id]));
    await command.execute(ctx('slash', equipped.id));

    const texts = reply.mock.calls.map((c) => (c[0] as { content: string }).content);
    expect(texts[0]).toMatch(/`missing` was not found in your inventory/);
    expect(texts[1]).toMatch(/was not found in your inventory/);
    expect(texts[2]).toMatch(/\+0, so there is no Crafting Dust to refund/);
    expect(texts[3]).toMatch(/Unequip it first/);
    expect(message.createMessageComponentCollector).not.toHaveBeenCalled();
    expect(await inventoryRepo.findById(theirs.id)).not.toBeNull();
  });

  it('with an id (prefix) destroys nothing until Confirm is pressed', async () => {
    const katana = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 });
    await createDismantleCommand(services).execute(ctx('prefix', null, [katana.id]));

    const confirmView = reply.mock.calls[0]![0] as { embeds: EmbedBuilder[] };
    expect(description(confirmView.embeds[0]!)).toMatch(/Dust refund: \*\*226\*\*/);
    expect(await inventoryRepo.findById(katana.id)).not.toBeNull();

    const intruder = interaction('dismantle:confirm', 'button', [], 'intruder');
    await collect(intruder);
    expect(intruder.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    await collect(interaction('dismantle:select', 'select', ['x']));
    expect(await inventoryRepo.findById(katana.id)).not.toBeNull();

    const confirm = interaction('dismantle:confirm', 'button');
    await collect(confirm);
    expect(lastUpdate(confirm).title).toBe('♻️ Gear dismantled');
    expect(lastUpdate(confirm).text).toMatch(/got back \*\*226\*\* Crafting Dust \(now 226\)/);
    expect(lastUpdate(confirm).rows).toEqual([]);
    expect(collector.stop).toHaveBeenCalledWith('done');
    expect(message.edit).not.toHaveBeenCalled();
    expect(await inventoryRepo.findById(katana.id)).toBeNull();
  });

  it('reports a failed confirm when the piece changed in the meantime', async () => {
    const katana = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 });
    await createDismantleCommand(services).execute(ctx('slash', katana.id));
    await inventoryRepo.update(katana.id, { state: 'IN_MARKET' });
    const confirm = interaction('dismantle:confirm', 'button');
    await collect(confirm);
    expect(lastUpdate(confirm).title).toBe('❌ Dismantle failed');
    expect(lastUpdate(confirm).text).toMatch(/IN_MARKET/);
    expect(await inventoryRepo.findById(katana.id)).not.toBeNull();
  });

  it('swallows Discord errors from expired interactions and deleted messages', async () => {
    const failing = (i: ReturnType<typeof interaction>) => {
      i.update.mockRejectedValue(new Error('Unknown interaction'));
      i.reply.mockRejectedValue(new Error('Unknown interaction'));
      return i;
    };
    const katana = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 });

    await createDismantleCommand(services).execute(ctx('slash', null));
    message.edit.mockRejectedValue(new Error('Unknown message'));
    await collect(failing(interaction('dismantle:select', 'select', [katana.id], 'intruder')));
    await collect(failing(interaction('dismantle:select', 'select', [katana.id])));
    await collect(failing(interaction('dismantle:close', 'button')));
    collector.emit('end', [], 'time');

    for (const customId of ['dismantle:cancel', 'dismantle:confirm']) {
      ({ message, collector } = fakeMessage());
      message.edit.mockRejectedValue(new Error('Unknown message'));
      reply.mockResolvedValue({ fetch: vi.fn().mockResolvedValue(message) });
      await createDismantleCommand(services).execute(ctx('slash', katana.id));
      await collect(failing(interaction(customId, 'button', [], 'intruder')));
      await collect(failing(interaction(customId, 'button')));
      collector.emit('end', [], 'time');
    }
    expect(await inventoryRepo.findById(katana.id)).toBeNull();
  });

  it('cancels without destroying anything, and times out by stripping the buttons', async () => {
    const katana = await give('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 });
    await createDismantleCommand(services).execute(ctx('slash', `  ${katana.id}  `));
    const cancel = interaction('dismantle:cancel', 'button');
    await collect(cancel);
    expect(lastUpdate(cancel).title).toBe('Dismantle cancelled');
    expect(await inventoryRepo.findById(katana.id)).not.toBeNull();
    expect(message.edit).not.toHaveBeenCalled();

    ({ message, collector } = fakeMessage());
    reply.mockResolvedValue({ fetch: vi.fn().mockResolvedValue(message) });
    await createDismantleCommand(services).execute(ctx('slash', katana.id));
    collector.emit('end', [], 'time');
    expect(message.edit).toHaveBeenCalledWith({ components: [] });
  });
});
