import { DatabaseError } from '@ririko/core';
import type {
  GameItem,
  GameItemRepository,
  UserInventoryItem,
  UserInventoryItemRepository,
} from '@ririko/database';
import type {
  EnhancementCost,
  EnhancementResult,
  EquipmentStats,
  GearDismantleResult,
} from './types.js';
import { CRAFTING_DUST_CODE } from './catalog.js';
import { ItemGrantService } from './item-grant.service.js';

export const MAX_ENHANCEMENT_LEVEL = 10;

/** Share of the Crafting Dust spent on a piece's enhancement levels that dismantling it refunds. */
export const GEAR_DISMANTLE_DUST_REFUND_RATE = 1;

/** The `obtainedFrom` tag on the Crafting Dust a gear dismantle refunds. */
export const GEAR_DISMANTLE_SOURCE = 'DISMANTLE_GEAR';

/**
 * Why a piece of gear cannot be dismantled, as a message players see, or null when it can.
 * Checks only the row and its definition, not who owns it. Pure: no I/O.
 */
export function gearDismantleBlocker(
  invItem: Pick<UserInventoryItem, 'id' | 'enhancementLevel' | 'equippedToCardId' | 'state'>,
  itemDef: Pick<GameItem, 'name' | 'type'>,
): string | null {
  if (itemDef.type !== 'EQUIPMENT' && itemDef.type !== 'ACCESSORY') {
    return `**${itemDef.name}** is not gear. Only equipment and accessories can be dismantled.`;
  }
  if (invItem.equippedToCardId != null || invItem.state === 'EQUIPPED') {
    return (
      `**${itemDef.name}** is equipped to a card. Unequip it first with ` +
      `\`/card action:unequip-gear item_id:${invItem.id}\` or the **Unequip** button in \`/loadout\`.`
    );
  }
  if (invItem.state !== 'IDLE') {
    return (
      `**${itemDef.name}** is locked (${invItem.state}), for example listed on the market or in a trade. ` +
      'Take it off the market or finish the trade first.'
    );
  }
  if (invItem.enhancementLevel <= 0) {
    return `**${itemDef.name}** is +0, so there is no Crafting Dust to refund. Only enhanced gear can be dismantled.`;
  }
  return null;
}

export const RARITY_ENHANCEMENT_MULTIPLIERS: Record<string, number> = {
  COMMON: 1.0,
  UNCOMMON: 1.2,
  RARE: 1.5,
  SUPER_RARE: 2.0,
  ULTRA_RARE: 3.0,
  SECRET_RARE: 4.0,
  SPECIAL_ILLUSTRATION_RARE: 5.0,
  MYTHIC: 8.0,
};

/**
 * Computes scaled stats for an equipment piece at a given enhancement level (+0 to +10).
 * Base stats increase by +8% per level (up to +80% at +10).
 */
export function scaleEquipmentStats(
  baseStats: Record<string, number> | null | undefined,
  level: number,
): EquipmentStats {
  if (!baseStats) return {};

  const levelClamped = Math.max(0, Math.min(MAX_ENHANCEMENT_LEVEL, level));
  const multiplier = 1 + 0.08 * levelClamped;

  const scaled: EquipmentStats = {};

  if (baseStats.attack !== undefined) {
    scaled.attack = Math.round(baseStats.attack * multiplier);
  }
  if (baseStats.defense !== undefined) {
    scaled.defense = Math.round(baseStats.defense * multiplier);
  }
  if (baseStats.health !== undefined) {
    scaled.health = Math.round(baseStats.health * multiplier);
  }
  if (baseStats.speed !== undefined) {
    scaled.speed = Math.round(baseStats.speed * multiplier);
  }
  if (baseStats.critRate !== undefined) {
    scaled.critRate = +(baseStats.critRate + levelClamped * 0.005).toFixed(4);
  }
  if (baseStats.critDamage !== undefined) {
    scaled.critDamage = +(baseStats.critDamage + levelClamped * 0.01).toFixed(4);
  }
  if (baseStats.mitigation !== undefined) {
    scaled.mitigation = +(baseStats.mitigation + levelClamped * 0.005).toFixed(4);
  }
  if (baseStats.elementalMastery !== undefined) {
    scaled.elementalMastery = +(baseStats.elementalMastery + levelClamped * 0.01).toFixed(4);
  }
  if (baseStats.manaShield !== undefined) {
    scaled.manaShield = Math.round(baseStats.manaShield * multiplier);
  }
  if (baseStats.armorPiercing !== undefined) {
    scaled.armorPiercing = +(baseStats.armorPiercing + levelClamped * 0.005).toFixed(4);
  }
  if (baseStats.elementalResistance !== undefined) {
    scaled.elementalResistance = +(baseStats.elementalResistance + levelClamped * 0.005).toFixed(4);
  }
  if (baseStats.manaMax !== undefined) {
    scaled.manaMax = Math.round(baseStats.manaMax * multiplier);
  }
  if (baseStats.manaRegen !== undefined) {
    scaled.manaRegen = +(baseStats.manaRegen + levelClamped * 0.01).toFixed(4);
  }

  return scaled;
}

/**
 * Returns perk scaling tier or enhanced perk identifiers for +5 and +10 breakpoints.
 */
export function scaleEquipmentPerks(perks: string[] | null | undefined, level: number): string[] {
  if (!perks || perks.length === 0) return [];
  const levelClamped = Math.max(0, Math.min(MAX_ENHANCEMENT_LEVEL, level));

  return perks.map((perk) => {
    if (levelClamped >= 10) {
      return `${perk}_T3`;
    } else if (levelClamped >= 5) {
      return `${perk}_T2`;
    }
    return perk;
  });
}

export class EnhancementService {
  private readonly grants: ItemGrantService;

  constructor(
    private readonly itemRepo: GameItemRepository,
    private readonly inventoryRepo: UserInventoryItemRepository,
  ) {
    this.grants = new ItemGrantService(itemRepo, inventoryRepo);
  }

  /** Crafting Dust the user currently holds. */
  getDustBalance(userId: string): Promise<number> {
    return this.grants.countOwned(userId, CRAFTING_DUST_CODE);
  }

  /**
   * Calculates Crafting Dust and Credit costs to upgrade from currentLevel to currentLevel + 1.
   */
  getEnhancementCost(rarity: string, currentLevel: number): EnhancementCost {
    if (currentLevel >= MAX_ENHANCEMENT_LEVEL) {
      return { dustCost: 0, creditCost: 0 };
    }

    const multiplier = RARITY_ENHANCEMENT_MULTIPLIERS[rarity.toUpperCase()] ?? 1.0;
    const targetLevel = currentLevel + 1;

    const baseDust = targetLevel * 25;
    const baseCredits = targetLevel * 200;

    return {
      dustCost: Math.round(baseDust * multiplier),
      creditCost: Math.round(baseCredits * multiplier),
    };
  }

  /**
   * Crafting Dust that dismantling a piece of `rarity` at enhancement `level` refunds: the dust
   * each of its levels cost (+0 to +1 up to +(level-1) to +level), times
   * GEAR_DISMANTLE_DUST_REFUND_RATE. Credits are never refunded.
   */
  getDismantleRefund(rarity: string, level: number): number {
    const clamped = Math.max(0, Math.min(MAX_ENHANCEMENT_LEVEL, Math.trunc(level)));
    let dust = 0;
    for (let l = 0; l < clamped; l++) dust += this.getEnhancementCost(rarity, l).dustCost;
    return Math.floor(dust * GEAR_DISMANTLE_DUST_REFUND_RATE);
  }

  /**
   * Destroys an enhanced piece of gear and refunds the Crafting Dust its levels cost. The row is
   * re-read and checked inside the user's inventory transaction, so a second press cannot refund
   * twice. Throws a player-facing DatabaseError and changes nothing when the piece is not eligible.
   */
  async dismantle(userId: string, userItemId: string): Promise<GearDismantleResult> {
    return this.inventoryRepo.inUserTransaction(userId, async (tx) => {
      const invItem = await this.inventoryRepo.findById(userItemId, tx);
      if (!invItem || invItem.userId !== userId) {
        throw new DatabaseError('Item not found or does not belong to you');
      }
      const itemDef = await this.itemRepo.findById(invItem.itemId, tx);
      if (!itemDef) {
        throw new DatabaseError('Item definition not found in catalog');
      }
      const blocker = gearDismantleBlocker(invItem, itemDef);
      if (blocker) throw new DatabaseError(blocker);

      const dustRefunded = this.getDismantleRefund(itemDef.rarity, invItem.enhancementLevel);
      await this.inventoryRepo.delete(invItem.id, tx);
      const granted = await this.grants.grant(
        userId,
        CRAFTING_DUST_CODE,
        dustRefunded,
        GEAR_DISMANTLE_SOURCE,
        tx,
      );
      if (!granted) {
        throw new DatabaseError('Crafting Dust is missing from the item catalog');
      }

      return {
        userItemId: invItem.id,
        itemName: itemDef.name,
        rarity: itemDef.rarity,
        subtype: itemDef.subtype,
        previousLevel: invItem.enhancementLevel,
        dustRefunded,
        dustBalance: await this.grants.countOwned(userId, CRAFTING_DUST_CODE, tx),
      };
    });
  }

  getScaledStats(
    baseStats: Record<string, number> | null | undefined,
    level: number,
  ): EquipmentStats {
    return scaleEquipmentStats(baseStats, level);
  }

  getScaledPerks(perks: string[] | null | undefined, level: number): string[] {
    return scaleEquipmentPerks(perks, level);
  }

  /**
   * Performs an equipment enhancement from +N to +(N+1), spending the user's Crafting Dust.
   * Credits are checked here; the caller debits them through the economy ledger.
   */
  async enhance(
    userId: string,
    userItemId: string,
    userCredits: bigint | number,
  ): Promise<EnhancementResult> {
    const invItem = await this.inventoryRepo.findById(userItemId);
    if (!invItem || invItem.userId !== userId) {
      throw new DatabaseError('Item not found or does not belong to you');
    }

    const itemDef = await this.itemRepo.findById(invItem.itemId);
    if (!itemDef) {
      throw new DatabaseError('Item definition not found in catalog');
    }

    if (itemDef.type !== 'EQUIPMENT' && itemDef.type !== 'ACCESSORY') {
      throw new DatabaseError('Only equipment and accessories can be enhanced');
    }

    if (invItem.enhancementLevel >= MAX_ENHANCEMENT_LEVEL) {
      throw new DatabaseError(`Item is already at maximum enhancement (+${MAX_ENHANCEMENT_LEVEL})`);
    }

    const cost = this.getEnhancementCost(itemDef.rarity, invItem.enhancementLevel);
    const creditsNum = Number(userCredits);
    const userDust = await this.getDustBalance(userId);

    if (userDust < cost.dustCost) {
      throw new DatabaseError(
        `Insufficient Crafting Dust! Required: ${cost.dustCost} Dust, but you only have ${userDust} Dust.`,
      );
    }
    if (creditsNum < cost.creditCost) {
      throw new DatabaseError(
        `Insufficient Credits! Required: ${cost.creditCost} Credits, but you only have ${creditsNum} Credits.`,
      );
    }

    await this.grants.consume(userId, CRAFTING_DUST_CODE, cost.dustCost);

    const newLevel = invItem.enhancementLevel + 1;
    const updated = await this.inventoryRepo.update(userItemId, {
      enhancementLevel: newLevel,
    });

    const scaledStats = this.getScaledStats(itemDef.baseStats, newLevel);
    const scaledPerks = this.getScaledPerks(itemDef.battlePerks, newLevel);

    return {
      success: true,
      item: updated,
      previousLevel: invItem.enhancementLevel,
      newLevel,
      dustSpent: cost.dustCost,
      creditsSpent: cost.creditCost,
      scaledStats,
      scaledPerks,
    };
  }
}
