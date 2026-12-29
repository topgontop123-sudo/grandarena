// GrandArena mod application bot.
// Run:  node discord/application-bot.mjs      (or: npm run bot)
// Keep it running while you want applications to work.
//
// What it does:
// - Posts an "Apply now" button in #mod-applications.
// - Button or /apply opens a short form (GrandArena name, why mod, time per day).
// - Answers go to #staff-chat with Approve / Deny buttons.
// - Approve gives the Mod role and sends a DM. Deny marks it and sends a DM.
//
// Needs in .env: DISCORD_BOT_TOKEN, DISCORD_GUILD_ID (optional if bot is in one server).

import fs from 'node:fs';
import path from 'node:path';
import {
  Client, GatewayIntentBits, Events, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
  REST, Routes, SlashCommandBuilder, PermissionFlagsBits,
} from 'discord.js';

const root = path.resolve(import.meta.dirname, '..');
loadEnv(path.join(root, '.env'));

const TOKEN = process.env.DISCORD_BOT_TOKEN;
if (!TOKEN) {
  console.error('Missing DISCORD_BOT_TOKEN in .env');
  process.exit(1);
}

const APPLY_CHANNEL = 'mod-applications';
const STAFF_CHANNEL = 'staff-chat';
const MOD_ROLE = 'Mod';
const OPEN_ID = 'modapp:open';
const MODAL_ID = 'modapp:modal';
const APPROVE_PREFIX = 'modapp:approve:';
const DENY_PREFIX = 'modapp:deny:';

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

function panelEmbed() {
  return new EmbedBuilder()
    .setColor(0xffd166)
    .setTitle('💬 Want to be a mod?')
    .setDescription(
      'Click **Apply now** below. A short form opens. Tell us:\n' +
      '1. Your GrandArena name\n2. Why you want to help\n3. How much time you can give each day\n\n' +
      'The staff team reads every application and answers you in a private message.\n\n' +
      'Mods keep the arena clean and fair, welcome new players, and help shape new updates.',
    );
}

function panelRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(OPEN_ID).setLabel('Apply now').setStyle(ButtonStyle.Success).setEmoji('📝'),
  );
}

function applicationModal() {
  const name = new TextInputBuilder()
    .setCustomId('ga_name').setLabel('Your GrandArena name').setStyle(TextInputStyle.Short)
    .setMaxLength(60).setRequired(true).setPlaceholder('Example: Alex');
  const why = new TextInputBuilder()
    .setCustomId('why').setLabel('Why do you want to be a mod?').setStyle(TextInputStyle.Paragraph)
    .setMaxLength(600).setRequired(true).setPlaceholder('Tell us why you want to help GrandArena.');
  const time = new TextInputBuilder()
    .setCustomId('time').setLabel('How much time can you give each day?').setStyle(TextInputStyle.Short)
    .setMaxLength(100).setRequired(true).setPlaceholder('Example: 2 hours in the evening');
  return new ModalBuilder().setCustomId(MODAL_ID).setTitle('Mod application')
    .addComponents(
      new ActionRowBuilder().addComponents(name),
      new ActionRowBuilder().addComponents(why),
      new ActionRowBuilder().addComponents(time),
    );
}

function findChannel(guild, name) {
  return guild.channels.cache.find((c) => c.name === name && c.isTextBased());
}

function isStaff(member) {
  if (!member) return false;
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  if (member.permissions.has(PermissionFlagsBits.ManageRoles)) return true;
  return member.roles.cache.some((r) => r.name === 'Mod' || r.name === 'Owner');
}

async function ensurePanel(guild) {
  const channel = findChannel(guild, APPLY_CHANNEL);
  if (!channel) return console.warn(`Channel #${APPLY_CHANNEL} not found. Run setup-server.mjs first.`);
  const recent = await channel.messages.fetch({ limit: 20 });
  const hasPanel = recent.some((m) => m.author.id === client.user.id && m.components?.some((row) => row.components?.some((c) => c.customId === OPEN_ID)));
  if (hasPanel) return console.log(`Apply panel is ready in #${APPLY_CHANNEL}.`);
  await channel.send({ embeds: [panelEmbed()], components: [panelRow()] });
  console.log(`Apply panel posted in #${APPLY_CHANNEL}.`);
}

async function registerCommands(client) {
  const cmds = [
    new SlashCommandBuilder().setName('apply').setDescription('Apply to be a GrandArena mod').toJSON(),
    new SlashCommandBuilder().setName('application-panel').setDescription('Post the Apply now button in this channel')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles).toJSON(),
  ];
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const guildId = process.env.DISCORD_GUILD_ID;
  if (guildId) {
    await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body: cmds });
  } else {
    await rest.put(Routes.applicationCommands(client.user.id), { body: cmds });
  }
  console.log('Slash commands ready: /apply and /application-panel.');
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Application bot online as ${c.user.tag}.`);
  try {
    await registerCommands(c);
    const guild = process.env.DISCORD_GUILD_ID ? await c.guilds.fetch(process.env.DISCORD_GUILD_ID) : c.guilds.cache.first();
    if (guild) await ensurePanel(guild);
    else console.warn('The bot is not in a server yet.');
  } catch (e) {
    console.error('Startup task failed:', e.message);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'apply') {
        return interaction.showModal(applicationModal());
      }
      if (interaction.commandName === 'application-panel') {
        if (!isStaff(interaction.member)) return interaction.reply({ content: 'Only staff can post the panel.', ephemeral: true });
        await interaction.channel.send({ embeds: [panelEmbed()], components: [panelRow()] });
        return interaction.reply({ content: 'Panel posted.', ephemeral: true });
      }
    }

    if (interaction.isButton()) {
      if (interaction.customId === OPEN_ID) {
        return interaction.showModal(applicationModal());
      }

      if (interaction.customId.startsWith(APPROVE_PREFIX) || interaction.customId.startsWith(DENY_PREFIX)) {
        const approve = interaction.customId.startsWith(APPROVE_PREFIX);
        const userId = interaction.customId.split(':')[2];
        if (!isStaff(interaction.member)) {
          return interaction.reply({ content: 'Only staff can answer applications.', ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        const guild = interaction.guild;
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) return interaction.editReply('That user is no longer in the server.');

        const old = interaction.message.embeds[0];
        const updated = EmbedBuilder.from(old);
        const disabledRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(APPROVE_PREFIX + userId).setLabel(approve ? 'Approved' : 'Approve').setStyle(ButtonStyle.Success).setDisabled(true),
          new ButtonBuilder().setCustomId(DENY_PREFIX + userId).setLabel(approve ? 'Deny' : 'Denied').setStyle(ButtonStyle.Danger).setDisabled(true),
        );

        if (approve) {
          const role = guild.roles.cache.find((r) => r.name === MOD_ROLE);
          if (!role) return interaction.editReply(`Role "${MOD_ROLE}" not found. Run setup-server.mjs first.`);
          await member.roles.add(role);
          updated.setColor(0x34d399).addFields({ name: 'Result', value: `✅ Approved by ${interaction.user.tag}` });
          await interaction.message.edit({ embeds: [updated], components: [disabledRow] });
          await member.send('🎉 Your GrandArena mod application is approved! Welcome to the Mod team. Use your new powers to keep the arena clean and fair.').catch(() => {});
          return interaction.editReply(`Approved ${member.user.tag}. They now have the ${MOD_ROLE} role.`);
        } else {
          updated.setColor(0xff5f9e).addFields({ name: 'Result', value: `❌ Denied by ${interaction.user.tag}` });
          await interaction.message.edit({ embeds: [updated], components: [disabledRow] });
          await member.send('Thank you for applying to be a GrandArena mod. The staff team said no for now. You can apply again later 💜').catch(() => {});
          return interaction.editReply(`Denied ${member.user.tag}.`);
        }
      }
    }

    if (interaction.isModalSubmit() && interaction.customId === MODAL_ID) {
      const name = interaction.fields.getTextInputValue('ga_name').trim();
      const why = interaction.fields.getTextInputValue('why').trim();
      const time = interaction.fields.getTextInputValue('time').trim();

      const staff = findChannel(interaction.guild, STAFF_CHANNEL);
      if (!staff) return interaction.reply({ content: 'Staff channel not found. Tell an admin.', ephemeral: true });

      const embed = new EmbedBuilder()
        .setColor(0x7c5cff)
        .setTitle('📝 New Mod application')
        .setDescription(`<@${interaction.user.id}> wants to be a mod.`)
        .addFields(
          { name: 'GrandArena name', value: name || '—' },
          { name: 'Why mod?', value: why || '—' },
          { name: 'Time per day', value: time || '—' },
          { name: 'Discord user', value: `${interaction.user.tag} (${interaction.user.id})` },
        )
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(APPROVE_PREFIX + interaction.user.id).setLabel('Approve').setStyle(ButtonStyle.Success).setEmoji('✅'),
        new ButtonBuilder().setCustomId(DENY_PREFIX + interaction.user.id).setLabel('Deny').setStyle(ButtonStyle.Danger).setEmoji('❌'),
      );

      await staff.send({ content: '<@&' + (interaction.guild.roles.cache.find((r) => r.name === MOD_ROLE)?.id || '0') + '> new application', embeds: [embed], components: [row] });
      return interaction.reply({ content: '✅ Your application was sent to the staff team. We will send you a private message with the answer.', ephemeral: true });
    }
  } catch (e) {
    console.error('Interaction error:', e);
    if (interaction.isRepliable()) {
      if (interaction.deferred || interaction.replied) await interaction.editReply('Something went wrong. Tell an admin.').catch(() => {});
      else await interaction.reply({ content: 'Something went wrong. Tell an admin.', ephemeral: true }).catch(() => {});
    }
  }
});

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const raw = fs.readFileSync(file, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

client.login(TOKEN).catch((e) => {
  console.error('Login failed:', e.message);
  process.exit(1);
});
