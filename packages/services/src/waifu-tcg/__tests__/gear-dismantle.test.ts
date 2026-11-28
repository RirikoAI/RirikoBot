import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabaseClient } from '@ririko/database';
import type { SqliteDatabaseClient, UserInventoryItem } from '@ririko/database';
import { GameItemRepository, UserInventoryItemRepository } from '@ririko/database';
import {
  CANONICAL_ITEMS,
  CRAFTING_DUST_CODE,
  EnhancementService,
  GEAR_DISMANTLE_DUST_REFUND_RATE,
  MAX_ENHANCEMENT_LEVEL,
  gearDismantleBlocker,
} from '../equipment/index.js';

const USER = 'user_dismantle';

describe('Waifu TCG: dismantling enhanced gear (STORY-206)', () => {
  let client: SqliteDatabaseClient;
  let itemRepo: GameItemRepository;
  let inventoryRepo: UserInventoryItemRepository;
  let service: EnhancementService;

  async function giveGear(
    code: string,
    fields: Partial<
      Pick<UserInventoryItem, 'enhancementLevel' | 'equippedToCardId' | 'state' | 'slot'>
    > & {
      userId?: string;
    } = {},
  ): Promise<UserInventoryItem> {
    const def = await itemRepo.findByCode(code);
    if (!def) throw new Error(`missing catalog item ${code}`);
    return inventoryRepo.create({
      userId: fields.userId ?? USER,
      itemId: def.id,
      quantity: 1,
      enhancementLevel: fields.enhancementLevel ?? 0,
      equippedToCardId: fields.equippedToCardId ?? null,
      slot: fields.slot ?? 'NONE',
      state: fields.state ?? 'IDLE',
      obtainedFrom: 'TEST',
    });
  }

  async function giveDust(quantity: number): Promise<void> {
    const dust = await itemRepo.findByCode(CRAFTING_DUST_CODE);
    await inventoryRepo.create({ userId: USER, itemId: dust!.id, quantity });
  }

  beforeEach(async () => {
    const rawClient = await createDatabaseClient({ dialect: 'sqlite', url: ':memory:' });
    if (rawClient.dialect !== 'sqlite') throw new Error('Expected sqlite client');
    client = rawClient;
    client.raw.exec(`
      CREATE TABLE game_items (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        type TEXT NOT NULL,
        subtype TEXT NOT NULL,
        rarity TEXT NOT NULL DEFAULT 'COMMON',
        base_stats TEXT DEFAULT '{}',
        battle_perks TEXT DEFAULT '[]',
        consumable_effect TEXT DEFAULT '{}',
        is_shop_buyable INTEGER NOT NULL DEFAULT 1,
        shop_price INTEGER NOT NULL DEFAULT 100,
        max_daily_purchases INTEGER NOT NULL DEFAULT 5,
        is_tradeable INTEGER NOT NULL DEFAULT 1,
        owner_overridden INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE user_inventory_items (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        enhancement_level INTEGER NOT NULL DEFAULT 0,
        equipped_to_card_id TEXT,
        slot TEXT NOT NULL DEFAULT 'NONE',
        state TEXT NOT NULL DEFAULT 'IDLE',
        obtained_from TEXT NOT NULL DEFAULT 'SHOP',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    itemRepo = new GameItemRepository(client);
    inventoryRepo = new UserInventoryItemRepository(client);
    service = new EnhancementService(itemRepo, inventoryRepo);
    for (const item of CANONICAL_ITEMS) await itemRepo.create(item);
  });

  afterEach(async () => {
    await client.close();
  });

  describe('getDismantleRefund', () => {
    it('refunds every level of dust at a 100% rate', () => {
      expect(GEAR_DISMANTLE_DUST_REFUND_RATE).toBe(1);
      expect(service.getDismantleRefund('RARE', 3)).toBe(38 + 75 + 113);
      expect(service.getDismantleRefund('RARE', 3)).toBe(226);
      expect(service.getDismantleRefund('MYTHIC', 10)).toBe(11000);
    });

    it('sums the rounded per-level costs of getEnhancementCost', () => {
      for (const rarity of ['COMMON', 'UNCOMMON', 'SUPER_RARE', 'SECRET_RARE']) {
        let expected = 0;
        for (let l = 0; l < 7; l++) expected += service.getEnhancementCost(rarity, l).dustCost;
        expect(service.getDismantleRefund(rarity, 7)).toBe(expected);
      }
    });

    it('returns 0 at +0 and clamps the level to 0..MAX_ENHANCEMENT_LEVEL', () => {
      expect(service.getDismantleRefund('RARE', 0)).toBe(0);
      expect(service.getDismantleRefund('RARE', -4)).toBe(0);
      expect(service.getDismantleRefund('MYTHIC', MAX_ENHANCEMENT_LEVEL + 5)).toBe(11000);
    });
  });

  describe('gearDismantleBlocker', () => {
    const gear = { name: 'Blade', type: 'EQUIPMENT' };
    const row = { id: 'row1', enhancementLevel: 2, equippedToCardId: null, state: 'IDLE' };

    it('allows idle, unequipped, enhanced equipment and accessories', () => {
      expect(gearDismantleBlocker(row, gear)).toBeNull();
      expect(gearDismantleBlocker(row, { name: 'Ring', type: 'ACCESSORY' })).toBeNull();
    });

    it('names the reason for every refusal', () => {
      expect(gearDismantleBlocker(row, { name: 'Potion', type: 'CONSUMABLE' })).toMatch(/not gear/);
      expect(gearDismantleBlocker({ ...row, equippedToCardId: 'card1' }, gear)).toMatch(
        /Unequip it first.*row1/,
      );
      expect(gearDismantleBlocker({ ...row, state: 'EQUIPPED' }, gear)).toMatch(/Unequip it first/);
      expect(gearDismantleBlocker({ ...row, state: 'IN_MARKET' }, gear)).toMatch(/IN_MARKET/);
      expect(gearDismantleBlocker({ ...row, enhancementLevel: 0 }, gear)).toMatch(/\+0/);
    });
  });

  describe('dismantle', () => {
    it('destroys the piece and refunds its dust in one transaction', async () => {
      await giveDust(50);
      const katana = await giveGear('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 3 });

      const result = await service.dismantle(USER, katana.id);

      expect(result).toEqual({
        userItemId: katana.id,
        itemName: expect.any(String),
        rarity: 'RARE',
        subtype: 'WEAPON',
        previousLevel: 3,
        dustRefunded: 226,
        dustBalance: 276,
      });
      expect(await inventoryRepo.findById(katana.id)).toBeNull();
      expect(await service.getDustBalance(USER)).toBe(276);
      const dustRows = (await inventoryRepo.findByUser(USER)).filter(
        (r) => r.obtainedFrom === 'DISMANTLE_GEAR',
      );
      expect(dustRows).toHaveLength(0); // merged into the existing IDLE dust stack
    });

    it('creates a dust stack tagged DISMANTLE_GEAR when the player holds no dust', async () => {
      const ring = await giveGear('RING_BLAZING_SUN', { enhancementLevel: 1 });
      const result = await service.dismantle(USER, ring.id);
      expect(result.dustRefunded).toBe(38);
      expect(result.dustBalance).toBe(38);
      const rows = await inventoryRepo.findByUser(USER);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.obtainedFrom).toBe('DISMANTLE_GEAR');
    });

    it('refuses a second dismantle of the same row', async () => {
      const katana = await giveGear('WEAPON_OBSIDIAN_KATANA', { enhancementLevel: 2 });
      await service.dismantle(USER, katana.id);
      await expect(service.dismantle(USER, katana.id)).rejects.toThrow(/not found/);
      expect(await service.getDustBalance(USER)).toBe(38 + 75);
    });

    it('refuses a missing row or one owned by someone else', async () => {
      const theirs = await giveGear('WEAPON_OBSIDIAN_KATANA', {
        enhancementLevel: 3,
        userId: 'someone_else',
      });
      await expect(service.dismantle(USER, 'no-such-row')).rejects.toThrow(/not found/);
      await expect(service.dismantle(USER, theirs.id)).rejects.toThrow(/does not belong to you/);
      expect(await inventoryRepo.findById(theirs.id)).not.toBeNull();
      expect(await service.getDustBalance(USER)).toBe(0);
    });

    it('refuses an item that is not gear', async () => {
      const potion = await giveGear('POTION_MINOR_HP', { enhancementLevel: 2 });
      await expect(service.dismantle(USER, potion.id)).rejects.toThrow(/not gear/);
      expect(await inventoryRepo.findById(potion.id)).not.toBeNull();
    });

    it('refuses a +0 piece', async () => {
      const blade = await giveGear('WEAPON_NOVICE_BLADE');
      await expect(service.dismantle(USER, blade.id)).rejects.toThrow(/no Crafting Dust to refund/);
      expect(await inventoryRepo.findById(blade.id)).not.toBeNull();
    });

    it('refuses equipped gear and says to unequip it first', async () => {
      const onCard = await giveGear('WEAPON_OBSIDIAN_KATANA', {
        enhancementLevel: 4,
        equippedToCardId: 'card_1',
        slot: 'WEAPON',
        state: 'EQUIPPED',
      });
      const flaggedOnly = await giveGear('ARMOR_MAGMA_MAIL', {
        enhancementLevel: 1,
        equippedToCardId: 'card_2',
      });
      await expect(service.dismantle(USER, onCard.id)).rejects.toThrow(/Unequip it first/);
      await expect(service.dismantle(USER, flaggedOnly.id)).rejects.toThrow(/Unequip it first/);
      expect(await inventoryRepo.findById(onCard.id)).not.toBeNull();
      expect(await inventoryRepo.findById(flaggedOnly.id)).not.toBeNull();
      expect(await service.getDustBalance(USER)).toBe(0);
    });

    it('refuses gear in any state other than IDLE', async () => {
      const listed = await giveGear('WEAPON_OBSIDIAN_KATANA', {
        enhancementLevel: 2,
        state: 'IN_MARKET',
      });
      await expect(service.dismantle(USER, listed.id)).rejects.toThrow(/IN_MARKET/);
      expect((await inventoryRepo.findById(listed.id))!.state).toBe('IN_MARKET');
    });
  });
});
