import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  type Message,
  type MessageComponentInteraction,
} from 'discord.js';
import { CommandCategory, type Command, type CommandContext } from '@ririko/discord';
import type { GameItem, UserInventoryItem } from '@ririko/database';
import {
  ALL_GEAR_SLOTS,
  gearDismantleBlocker,
  type EquipmentStats,
  type GearDismantleResult,
  type GearSlot,
} from '@ririko/services';
import type { BotServices } from '../../services.js';
import { formatStats } from './gear-menu.js';

/** The gear slots plus "All". */
export type DismantleCategory = 'ALL' | GearSlot;

export const DISMANTLE_PAGE_SIZE = 25;
const MENU_TIMEOUT_MS = 180_000;

const CATEGORY_LABELS: Record<DismantleCategory, string> = {
  ALL: '🗂️ All',
  WEAPON: '⚔️ Weapon',
  ARMOR: '🛡️ Armor',
  RELIC: '🔮 Relic',
  RING: '💍 Ring',
  AMULET: '📿 Amulet',
  TALISMAN: '🪶 Talisman',
};

export const DISMANTLE_CATEGORIES: DismantleCategory[] = ['ALL', ...ALL_GEAR_SLOTS];

const SLOT_NAMES: Record<string, string> = {
  WEAPON: 'Weapon',
  ARMOR: 'Armor',
  RELIC: 'Relic',
  RING: 'Ring',
  AMULET: 'Amulet',
  TALISMAN: 'Talisman',
};

const HOW_TO_ENHANCE =
  'Enhance a piece with the **Enhance** button in `/loadout`, then unequip it to dismantle it here.';

/** One piece of gear that can be dismantled, with the dust it refunds. */
export interface DismantleCandidate {
  inventoryItem: UserInventoryItem;
  item: GameItem;
  refund: number;
  stats: EquipmentStats;
}

export interface DismantleMenuState {
  category: DismantleCategory;
  /** Every dismantlable piece the user holds, all categories. */
  allCandidates: DismantleCandidate[];
  /** allCandidates filtered to `category`. */
  candidates: DismantleCandidate[];
  page: number;
  /** Inventory row id of the piece shown in the detail view. */
  selectedId?: string | undefined;
  dust: number;
  notice?: string | undefined;
}

type MenuRow = ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>;

function slotName(item: Pick<GameItem, 'subtype'>): string {
  return SLOT_NAMES[item.subtype] ?? item.subtype;
}

function itemIcon(item: Pick<GameItem, 'type'>): string {
  return item.type === 'ACCESSORY' ? '💍' : '⚔️';
}

/** Detail block for one piece: name, rarity, slot, level, stats, refund and dust balance. */
export function formatDismantleDetail(candidate: DismantleCandidate, dust: number): string {
  const { item, inventoryItem, refund } = candidate;
  return (
    `🎯 **${item.name}** +${inventoryItem.enhancementLevel}` +
    `\nRarity: **${item.rarity}** · Slot: **${slotName(item)}** · ID: \`${inventoryItem.id}\`` +
    `\nStats: ${formatStats(candidate.stats)}` +
    `\n\n🧪 Dust refund: **${refund.toLocaleString()}** (you have ${dust.toLocaleString()}, ` +
    `${(dust + refund).toLocaleString()} after)` +
    '\n⚠️ The piece is destroyed. Credits spent on enhancing are not refunded.'
  );
}

/** Success line shown after a dismantle. */
export function formatDismantleNotice(result: GearDismantleResult): string {
  return (
    `✅ Dismantled **${result.itemName}** +${result.previousLevel} [${result.rarity}] and got back ` +
    `**${result.dustRefunded.toLocaleString()}** Crafting Dust (now ${result.dustBalance.toLocaleString()}).`
  );
}

/** Clamps a requested page to the pages a list of `count` entries has. */
export function clampDismantlePage(page: number, count: number): number {
  const totalPages = Math.max(1, Math.ceil(count / DISMANTLE_PAGE_SIZE));
  return Math.max(0, Math.min(Math.trunc(page), totalPages - 1));
}

/** Embed and components for the interactive dismantle menu. Pure: no I/O. */
export function buildDismantleMenuView(state: DismantleMenuState): {
  embed: EmbedBuilder;
  components: MenuRow[];
} {
  const totalPages = Math.max(1, Math.ceil(state.candidates.length / DISMANTLE_PAGE_SIZE));
  const page = clampDismantlePage(state.page, state.candidates.length);
  const paged = state.candidates.slice(
    page * DISMANTLE_PAGE_SIZE,
    (page + 1) * DISMANTLE_PAGE_SIZE,
  );
  const selected = state.candidates.find((c) => c.inventoryItem.id === state.selectedId);

  let body: string;
  if (state.allCandidates.length === 0) {
    body = `*You have no enhanced gear to dismantle.* Only idle, unequipped gear at +1 or higher can be dismantled.\n${HOW_TO_ENHANCE}`;
  } else if (state.candidates.length === 0) {
    body = '*No enhanced gear in this category.* Pick another category.';
  } else {
    body = paged
      .map((c) => {
        const marker = c.inventoryItem.id === state.selectedId ? '👉 ' : '• ';
        return (
          `${marker}${itemIcon(c.item)} **${c.item.name}** +${c.inventoryItem.enhancementLevel} ` +
          `[${c.item.rarity} · ${slotName(c.item)}] — 🧪 ${c.refund.toLocaleString()} Dust`
        );
      })
      .join('\n');
    body += selected
      ? `\n\n${formatDismantleDetail(selected, state.dust)}`
      : '\n\nChoose a piece below to see its refund.';
    if (totalPages > 1) {
      const start = page * DISMANTLE_PAGE_SIZE + 1;
      const end = Math.min((page + 1) * DISMANTLE_PAGE_SIZE, state.candidates.length);
      body += `\n\n📄 Showing ${start}–${end} of ${state.candidates.length} (Page ${page + 1}/${totalPages})`;
    }
  }

  const embed = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle(`♻️ Dismantle Gear — ${CATEGORY_LABELS[state.category]}`)
    .setDescription((state.notice ? `${state.notice}\n\n` : '') + body)
    .setFooter({
      text: `🧪 Crafting Dust: ${state.dust.toLocaleString()} | Dismantling refunds 100% of the dust a piece's levels cost`,
    });

  const rows: MenuRow[] = [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('dismantle:category')
        .setPlaceholder('Choose a category')
        .addOptions(
          DISMANTLE_CATEGORIES.map((cat) => ({
            label: CATEGORY_LABELS[cat],
            value: cat,
            default: cat === state.category,
          })),
        ),
    ),
  ];

  if (paged.length > 0) {
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('dismantle:select')
          .setPlaceholder(
            totalPages > 1
              ? `Choose gear to dismantle (Page ${page + 1}/${totalPages})`
              : 'Choose gear to dismantle',
          )
          .addOptions(
            paged.map((c) => ({
              label: `${c.item.name} +${c.inventoryItem.enhancementLevel}`.slice(0, 100),
              description:
                `${c.item.rarity} ${slotName(c.item)} · refunds ${c.refund.toLocaleString()} Dust`.slice(
                  0,
                  100,
                ),
              value: c.inventoryItem.id,
              default: c.inventoryItem.id === state.selectedId,
            })),
          ),
      ),
    );
  }

  if (totalPages > 1) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId('dismantle:prev')
          .setLabel('◀ Prev')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page === 0),
        new ButtonBuilder()
          .setCustomId('dismantle:page_info')
          .setLabel(`Page ${page + 1} / ${totalPages}`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder()
          .setCustomId('dismantle:next')
          .setLabel('Next ▶')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page >= totalPages - 1),
      ),
    );
  }

  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('dismantle:dismantle')
        .setLabel(
          selected ? `♻️ Dismantle (+${selected.refund.toLocaleString()} dust)` : '♻️ Dismantle',
        )
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!selected),
      new ButtonBuilder()
        .setCustomId('dismantle:close')
        .setLabel('Close')
        .setStyle(ButtonStyle.Secondary),
    ),
  );

  return { embed, components: rows };
}

/** Embed and Confirm/Cancel buttons for dismantling one piece by id. Pure: no I/O. */
export function buildDismantleConfirmView(
  candidate: DismantleCandidate,
  dust: number,
): { embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] } {
  const embed = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle('♻️ Dismantle this piece?')
    .setDescription(
      `${formatDismantleDetail(candidate, dust)}\n\nNothing is destroyed until you press **Confirm**.`,
    );
  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('dismantle:confirm')
        .setLabel(`Confirm (+${candidate.refund.toLocaleString()} dust)`)
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId('dismantle:cancel')
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
  return { embed, components };
}

function toCandidate(
  services: BotServices,
  inventoryItem: UserInventoryItem,
  item: GameItem,
): DismantleCandidate {
  const enhancement = services.enhancementService;
  return {
    inventoryItem,
    item,
    refund: enhancement.getDismantleRefund(item.rarity, inventoryItem.enhancementLevel),
    stats: enhancement.getScaledStats(item.baseStats, inventoryItem.enhancementLevel),
  };
}

/** Every piece the user can dismantle now: idle, unequipped, enhanced gear, largest refund first. */
export async function loadDismantleCandidates(
  services: BotServices,
  userId: string,
): Promise<DismantleCandidate[]> {
  const rows = await services.userInventoryItemRepo.findByUser(userId, { state: 'IDLE' });
  const defs = new Map<string, GameItem | null>();
  const candidates: DismantleCandidate[] = [];
  for (const row of rows) {
    if (row.enhancementLevel <= 0 || row.equippedToCardId != null) continue;
    if (!defs.has(row.itemId))
      defs.set(row.itemId, await services.gameItemRepo.findById(row.itemId));
    const def = defs.get(row.itemId);
    if (!def || gearDismantleBlocker(row, def) !== null) continue;
    candidates.push(toCandidate(services, row, def));
  }
  return candidates.sort((a, b) => b.refund - a.refund || a.item.name.localeCompare(b.item.name));
}

/** Loads everything the dismantle menu shows for one category. */
export async function loadDismantleMenuState(
  services: BotServices,
  userId: string,
  category: DismantleCategory,
  selectedId?: string | undefined,
  page = 0,
): Promise<DismantleMenuState> {
  const allCandidates = await loadDismantleCandidates(services, userId);
  const candidates =
    category === 'ALL' ? allCandidates : allCandidates.filter((c) => c.item.subtype === category);
  const stillThere = candidates.some((c) => c.inventoryItem.id === selectedId);
  return {
    category,
    allCandidates,
    candidates,
    page: clampDismantlePage(page, candidates.length),
    selectedId: stillThere ? selectedId : undefined,
    dust: await services.enhancementService.getDustBalance(userId),
  };
}

async function replyMessage(
  ctx: CommandContext,
  payload: { embeds: EmbedBuilder[]; components: MenuRow[] },
): Promise<Message | undefined> {
  const reply = await ctx.reply(payload);
  const message = (
    reply && typeof reply === 'object' && 'fetch' in reply
      ? await (reply as Message).fetch()
      : reply
  ) as Message | undefined;
  if (!message || typeof message !== 'object' || !('createMessageComponentCollector' in message))
    return undefined;
  return message;
}

async function refuseOtherUser(interaction: MessageComponentInteraction): Promise<void> {
  await interaction
    .reply({
      content: '⏳ This dismantle menu belongs to someone else. Run `/dismantle` to open your own.',
      flags: MessageFlags.Ephemeral,
    })
    .catch(() => {});
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Opens the interactive dismantle menu: category picker, gear picker, detail, Dismantle & Close. */
export async function openDismantleMenu(ctx: CommandContext, services: BotServices): Promise<void> {
  const userId = ctx.user.id;
  let state = await loadDismantleMenuState(services, userId, 'ALL');
  const initial = buildDismantleMenuView(state);
  const message = await replyMessage(ctx, {
    embeds: [initial.embed],
    components: initial.components,
  });
  if (!message) return;

  const collector = message.createMessageComponentCollector({ time: MENU_TIMEOUT_MS });

  collector.on('collect', async (interaction: MessageComponentInteraction) => {
    if (interaction.user.id !== userId) {
      await refuseOtherUser(interaction);
      return;
    }

    let notice: string | undefined;
    let category = state.category;
    let selectedId = state.selectedId;
    let page = state.page;

    try {
      if (interaction.isStringSelectMenu() && interaction.customId === 'dismantle:category') {
        const picked = interaction.values[0] as DismantleCategory | undefined;
        category = picked && DISMANTLE_CATEGORIES.includes(picked) ? picked : state.category;
        selectedId = undefined;
        page = 0;
      } else if (interaction.isStringSelectMenu() && interaction.customId === 'dismantle:select') {
        selectedId = interaction.values[0];
        const idx = state.candidates.findIndex((c) => c.inventoryItem.id === selectedId);
        if (idx >= 0) page = Math.floor(idx / DISMANTLE_PAGE_SIZE);
      } else if (interaction.isButton() && interaction.customId === 'dismantle:prev') {
        page = Math.max(0, state.page - 1);
        selectedId = undefined;
      } else if (interaction.isButton() && interaction.customId === 'dismantle:next') {
        page = state.page + 1;
        selectedId = undefined;
      } else if (interaction.isButton() && interaction.customId === 'dismantle:close') {
        collector.stop('closed');
        await interaction.update({ components: [] }).catch(() => {});
        return;
      } else if (interaction.isButton() && interaction.customId === 'dismantle:dismantle') {
        if (state.selectedId) {
          const result = await services.enhancementService.dismantle(userId, state.selectedId);
          notice = formatDismantleNotice(result);
          selectedId = undefined;
        }
      }
    } catch (err: unknown) {
      notice = `❌ **Dismantle failed**: ${errorMessage(err)}`;
      selectedId = undefined;
    }

    state = await loadDismantleMenuState(services, userId, category, selectedId, page);
    state.notice = notice;
    const view = buildDismantleMenuView(state);
    await interaction.update({ embeds: [view.embed], components: view.components }).catch(() => {});
  });

  collector.on('end', async (_collected, reason) => {
    if (reason !== 'closed') await message.edit({ components: [] }).catch(() => {});
  });
}

/** `/dismantle id:<item>`: shows the piece with Confirm and Cancel; nothing changes before Confirm. */
export async function confirmDismantle(
  ctx: CommandContext,
  services: BotServices,
  userItemId: string,
): Promise<void> {
  const userId = ctx.user.id;
  const row = await services.userInventoryItemRepo.findById(userItemId);
  const def =
    row && row.userId === userId ? await services.gameItemRepo.findById(row.itemId) : null;
  if (!row || !def) {
    await ctx.reply({
      content: `❌ Item \`${userItemId}\` was not found in your inventory. Run \`/dismantle\` to pick from your gear.`,
    });
    return;
  }
  const blocker = gearDismantleBlocker(row, def);
  if (blocker) {
    await ctx.reply({ content: `❌ ${blocker}` });
    return;
  }

  const candidate = toCandidate(services, row, def);
  const dust = await services.enhancementService.getDustBalance(userId);
  const view = buildDismantleConfirmView(candidate, dust);
  const message = await replyMessage(ctx, { embeds: [view.embed], components: view.components });
  if (!message) return;

  const collector = message.createMessageComponentCollector({ time: MENU_TIMEOUT_MS });

  collector.on('collect', async (interaction: MessageComponentInteraction) => {
    if (interaction.user.id !== userId) {
      await refuseOtherUser(interaction);
      return;
    }
    if (!interaction.isButton()) return;

    if (interaction.customId === 'dismantle:cancel') {
      collector.stop('done');
      const embed = new EmbedBuilder()
        .setColor(0x99aab5)
        .setTitle('Dismantle cancelled')
        .setDescription(`Nothing was dismantled. **${def.name}** stays in your inventory.`);
      await interaction.update({ embeds: [embed], components: [] }).catch(() => {});
      return;
    }

    if (interaction.customId === 'dismantle:confirm') {
      collector.stop('done');
      let embed: EmbedBuilder;
      try {
        const result = await services.enhancementService.dismantle(userId, userItemId);
        embed = new EmbedBuilder()
          .setColor(0x57f287)
          .setTitle('♻️ Gear dismantled')
          .setDescription(formatDismantleNotice(result));
      } catch (err: unknown) {
        embed = new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle('❌ Dismantle failed')
          .setDescription(errorMessage(err));
      }
      await interaction.update({ embeds: [embed], components: [] }).catch(() => {});
    }
  });

  collector.on('end', async (_collected, reason) => {
    if (reason !== 'done') await message.edit({ components: [] }).catch(() => {});
  });
}

/**
 * `/dismantle [id]`: destroys enhanced gear and refunds the Crafting Dust its levels cost.
 * With no id it opens the dismantle menu; with an id it asks to confirm that one piece.
 * Global: works in servers and DMs.
 */
export function createDismantleCommand(services: BotServices): Command {
  return {
    metadata: {
      name: 'dismantle',
      category: CommandCategory.TCG,
      description:
        'Dismantle enhanced gear to get back the Crafting Dust its levels cost (opens a menu without an id).',
      aliases: ['salvage', 'scrap'],
      usage: '/dismantle [id]',
      examples: ['/dismantle', '/dismantle id:<item_id>', '!dismantle <item_id>', '!salvage'],
      options: [
        {
          name: 'id',
          description: 'Inventory ID of the gear to dismantle (omit to open the dismantle menu)',
          type: 'STRING',
          required: false,
        },
      ],
    },
    async execute(ctx: CommandContext): Promise<void> {
      const id = (ctx.options.getString('id') ?? ctx.options.getRawArgs?.()[0])?.trim();
      if (id) await confirmDismantle(ctx, services, id);
      else await openDismantleMenu(ctx, services);
    },
  };
}
