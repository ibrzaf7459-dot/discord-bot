const {
  Client,
  GatewayIntentBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Events,
  EmbedBuilder,
  PermissionsBitField,
  Collection,
  ChannelType
} = require('discord.js');

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error("ERROR: DISCORD_TOKEN environment variable is not set.");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildEmojisAndStickers,
    GatewayIntentBits.GuildInvites
  ]
});

const PREFIX = '!';
const warnings = new Collection();
const afkUsers = new Collection();

// ─── SECURITY CONFIG ──────────────────────────────────────────────────────────
const security = {
  antiSpam: true,
  antiLinks: false,
  antiRaid: true,
  wordFilter: false,
  newAccountAge: 7, // flag accounts newer than X days
  bannedWords: [],
  spamThreshold: 5,    // messages
  spamInterval: 4000,  // within ms
  raidThreshold: 5,    // joins
  raidInterval: 10000  // within ms
};

const spamTracker = new Collection();    // userId -> [timestamps]
const raidTracker = new Collection();    // guildId -> [timestamps]
const inviteCache = new Collection();    // guildId -> Map(code -> uses)
const snapchats = new Collection();      // userId -> snapchat username
const xpData = new Collection();         // userId -> { xp, level }
const giveaways = new Collection();      // messageId -> giveaway data
const tickets = new Collection();        // channelId -> { userId, open }
const autoRoles = new Collection();      // guildId -> roleId
const welcomeConfig = new Collection();  // guildId -> { channel, message }
const goodbyeConfig = new Collection();  // guildId -> { channel, message }
const suggestions = new Collection();    // messageId -> { userId, text }

async function securityLog(guild, embed) {
  const logChannel = guild.channels.cache.find(
    c => c.type === ChannelType.GuildText &&
    (c.name === 'mod-log' || c.name === 'logs' || c.name === 'audit-log' || c.name === 'security-log')
  );
  if (logChannel) await logChannel.send({ embeds: [embed] }).catch(() => {});
}

async function inviteLog(guild, embed) {
  const ch = guild.channels.cache.find(
    c => c.type === ChannelType.GuildText &&
    (c.name === 'tracking-invites' || c.name === 'tracking invites' || c.name === 'invite-tracker' || c.name === 'invite-logs')
  );
  if (ch) await ch.send({ embeds: [embed] }).catch(() => {});
}

client.once(Events.ClientReady, async () => {
  console.log(`Bot is online! Logged in as ${client.user.tag}`);
  client.user.setActivity('!help for commands');

  // Cache all guild invites on startup
  for (const [, guild] of client.guilds.cache) {
    try {
      const invites = await guild.invites.fetch();
      inviteCache.set(guild.id, new Map(invites.map(i => [i.code, i.uses])));
    } catch {}
  }
});

// Keep invite cache up to date
client.on(Events.InviteCreate, async (invite) => {
  const cached = inviteCache.get(invite.guild.id) || new Map();
  cached.set(invite.code, invite.uses);
  inviteCache.set(invite.guild.id, cached);
});

client.on(Events.InviteDelete, async (invite) => {
  const cached = inviteCache.get(invite.guild.id);
  if (cached) cached.delete(invite.code);
});

// ─── AUTO VERIFY ON JOIN + ANTI-RAID + NEW ACCOUNT DETECTION ─────────────────
client.on(Events.GuildMemberAdd, async (member) => {
  const guild = member.guild;

  // ── Anti-Raid ──
  if (security.antiRaid) {
    const now = Date.now();
    if (!raidTracker.has(guild.id)) raidTracker.set(guild.id, []);
    const joins = raidTracker.get(guild.id);
    joins.push(now);
    const recent = joins.filter(t => now - t < security.raidInterval);
    raidTracker.set(guild.id, recent);

    if (recent.length >= security.raidThreshold) {
      // Lock all text channels
      const channels = guild.channels.cache.filter(c => c.type === ChannelType.GuildText);
      for (const [, ch] of channels) {
        await ch.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: false }).catch(() => {});
      }
      const embed = new EmbedBuilder()
        .setTitle('🚨 RAID DETECTED — Server Locked')
        .setDescription(`**${recent.length}** users joined in the last ${security.raidInterval / 1000}s.\nAll channels have been locked. Use \`!unlock\` to reopen them.`)
        .setColor(0xFF0000)
        .setTimestamp();
      await securityLog(guild, embed);
      raidTracker.set(guild.id, []);
    }
  }

  // ── New Account Detection ──
  const accountAge = (Date.now() - member.user.createdTimestamp) / (1000 * 60 * 60 * 24);
  if (accountAge < security.newAccountAge) {
    const embed = new EmbedBuilder()
      .setTitle('⚠️ New Account Joined')
      .setDescription(`<@${member.id}> (${member.user.tag}) joined with an account only **${Math.floor(accountAge)} day(s)** old.`)
      .setColor(0xFFA500)
      .setTimestamp();
    await securityLog(guild, embed);
  }

  // ── Invite Logger ──
  try {
    const newInvites = await guild.invites.fetch();
    const oldInvites = inviteCache.get(guild.id) || new Map();
    const usedInvite = newInvites.find(i => (oldInvites.get(i.code) || 0) < i.uses);

    inviteCache.set(guild.id, new Map(newInvites.map(i => [i.code, i.uses])));

    const inviterText = usedInvite
      ? `<@${usedInvite.inviter.id}> (${usedInvite.inviter.tag})`
      : 'Unknown (vanity/external link)';

    const embed = new EmbedBuilder()
      .setTitle('📨 New Member — Invite Tracked')
      .setColor(0x5865F2)
      .setThumbnail(member.user.displayAvatarURL())
      .addFields(
        { name: '👤 Member', value: `<@${member.id}> (${member.user.tag})`, inline: false },
        { name: '🔗 Invited By', value: inviterText, inline: true },
        { name: '🎟️ Invite Code', value: usedInvite ? `\`${usedInvite.code}\`` : 'Unknown', inline: true },
        { name: '📊 Total Uses', value: usedInvite ? `${usedInvite.uses}` : 'Unknown', inline: true },
        { name: '📅 Account Age', value: `${Math.floor(accountAge)} day(s)`, inline: true },
        { name: '🕐 Joined At', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: true }
      )
      .setFooter({ text: `User ID: ${member.id}` })
      .setTimestamp();

    // Send to tracking-invites channel
    await inviteLog(guild, embed);
    // Also send to mod-log as backup
    await securityLog(guild, embed);
  } catch {}

  // Remove Verified role if they had it (force re-verify)
  const verifiedRole = guild.roles.cache.find(r => r.name === 'Verified');
  if (verifiedRole && member.roles.cache.has(verifiedRole.id)) {
    await member.roles.remove(verifiedRole).catch(() => {});
  }

  // ── Auto-Role ──
  const autoRoleId = autoRoles.get(guild.id);
  if (autoRoleId) {
    const role = guild.roles.cache.get(autoRoleId);
    if (role) await member.roles.add(role).catch(() => {});
  }

  // ── Welcome Message ──
  const wConfig = welcomeConfig.get(guild.id);
  if (wConfig) {
    const wCh = guild.channels.cache.get(wConfig.channelId);
    if (wCh) {
      const text = wConfig.message.replace('{user}', `<@${member.id}>`).replace('{server}', guild.name);
      wCh.send(text).catch(() => {});
    }
  }

  // Find the verify channel (named "verify" or "verification")
  const verifyChannel = guild.channels.cache.find(
    c => c.type === ChannelType.GuildText &&
    (c.name === 'verify' || c.name === 'verification' || c.name === 'get-verified')
  );

  if (!verifyChannel) return;

  const button = new ButtonBuilder()
    .setCustomId('verify_button')
    .setLabel('✅ Verify to get access')
    .setStyle(ButtonStyle.Success);

  const row = new ActionRowBuilder().addComponents(button);

  const embed = new EmbedBuilder()
    .setTitle(`👋 Welcome to ${guild.name}, ${member.user.username}!`)
    .setDescription('Click the button below to verify and get access to all channels.')
    .setColor(0x5865F2)
    .setThumbnail(member.user.displayAvatarURL());

  await verifyChannel.send({ content: `<@${member.id}>`, embeds: [embed], components: [row] });
});

// ─── AFK CHECK ───────────────────────────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  // ── Anti-Spam ──
  if (security.antiSpam && !message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
    const now = Date.now();
    if (!spamTracker.has(message.author.id)) spamTracker.set(message.author.id, []);
    const timestamps = spamTracker.get(message.author.id);
    timestamps.push(now);
    const recent = timestamps.filter(t => now - t < security.spamInterval);
    spamTracker.set(message.author.id, recent);

    if (recent.length >= security.spamThreshold) {
      spamTracker.set(message.author.id, []);
      await message.member.timeout(60000, 'Auto-mod: Spamming').catch(() => {});
      await message.reply('🛑 You have been timed out for spamming.').catch(() => {});
      const embed = new EmbedBuilder()
        .setTitle('🛑 Auto-Mod: Spam Detected')
        .setDescription(`<@${message.author.id}> (${message.author.tag}) was timed out for spamming in <#${message.channel.id}>`)
        .setColor(0xFF0000)
        .setTimestamp();
      await securityLog(message.guild, embed);
      return;
    }
  }

  // ── Anti-Links ──
  if (security.antiLinks && !message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
    const linkRegex = /(https?:\/\/|discord\.gg\/|discord\.com\/invite\/)\S+/gi;
    if (linkRegex.test(message.content)) {
      await message.delete().catch(() => {});
      const warn = await message.channel.send(`🔗 <@${message.author.id}>, links are not allowed here.`);
      setTimeout(() => warn.delete().catch(() => {}), 5000);
      const embed = new EmbedBuilder()
        .setTitle('🔗 Auto-Mod: Link Deleted')
        .setDescription(`<@${message.author.id}> posted a link in <#${message.channel.id}>`)
        .setColor(0xFFA500)
        .setTimestamp();
      await securityLog(message.guild, embed);
      return;
    }
  }

  // ── Word Filter ──
  if (security.wordFilter && security.bannedWords.length > 0 && !message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
    const lower = message.content.toLowerCase();
    const found = security.bannedWords.find(w => lower.includes(w.toLowerCase()));
    if (found) {
      await message.delete().catch(() => {});
      const warn = await message.channel.send(`🚫 <@${message.author.id}>, that word is not allowed.`);
      setTimeout(() => warn.delete().catch(() => {}), 5000);
      const embed = new EmbedBuilder()
        .setTitle('🚫 Auto-Mod: Banned Word')
        .setDescription(`<@${message.author.id}> used a banned word in <#${message.channel.id}>`)
        .setColor(0xFF0000)
        .setTimestamp();
      await securityLog(message.guild, embed);
      return;
    }
  }

  // ── AFK Check ──
  if (message.mentions.users.size > 0) {
    message.mentions.users.forEach((user) => {
      if (afkUsers.has(user.id)) {
        message.reply(`💤 **${user.username}** is AFK: ${afkUsers.get(user.id)}`);
      }
    });
  }

  if (afkUsers.has(message.author.id)) {
    afkUsers.delete(message.author.id);
    message.reply(`👋 Welcome back, ${message.author.username}! AFK removed.`);
  }

  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/ +/);
  const command = args.shift().toLowerCase();

  // ══════════════════════════════════════════════════════════════════════════════
  // HELP
  // ══════════════════════════════════════════════════════════════════════════════

  if (command === 'help') {
    const embed = new EmbedBuilder()
      .setTitle('📖 Command List')
      .setColor(0x5865F2)
      .addFields(
        { name: '🔨 Moderation', value: '`!kick` `!ban` `!unban` `!timeout` `!untimeout` `!purge` `!warn` `!warnings` `!clearwarnings` `!slowmode` `!lock` `!unlock` `!nick`' },
        { name: '🏗️ Channel Management', value: '`!createchannel` `!deletechannel` `!clonechannel` `!renamechannel` `!topic` `!createcategory` `!deletecategory` `!createvoice` `!movechannel` `!channelinfo` `!channellist` `!createinvite`' },
        { name: '👑 Role Management', value: '`!createrole` `!deleterole` `!giverole` `!removerole` `!colorrole` `!listroles` `!roleinfo` `!mentionable` `!hoist`' },
        { name: '😀 Emoji Management', value: '`!addemoji` `!deleteemoji` `!listemojis`' },
        { name: '🖥️ Server Management', value: '`!serverinfo` `!cloneserver` `!renameserver` `!memberlist` `!botcount` `!channelcount`' },
        { name: '🎉 Fun', value: '`!8ball` `!coinflip` `!dice` `!joke` `!rps` `!say` `!reverse` `!mock` `!emojify` `!ship` `!rate` `!roast` `!compliment` `!wouldyourather` `!trivia`' },
        { name: '📊 Info', value: '`!userinfo` `!avatar` `!ping` `!botinfo`' },
        { name: '🛠️ Utility', value: '`!poll` `!afk` `!announce` `!calc` `!base64` `!decode64` `!remind` `!messagelog`' },
        { name: '🔐 Security', value: '`!securitystatus` `!antispam` `!antilinks` `!antiraid` `!wordfilter` `!addword` `!removeword` `!newaccountage`' },
        { name: '🎊 Giveaway', value: '`!giveaway <mins> <winners> <prize>` `!rerollgiveaway <msgID>`' },
        { name: '🎫 Tickets', value: '`!ticket` `!closeticket`' },
        { name: '⭐ Leveling', value: '`!level` `!leaderboard` `!setxp @user <amount>`' },
        { name: '👋 Welcome/Goodbye', value: '`!setwelcome #channel <msg>` `!setgoodbye #channel <msg>` `!testwelcome`' },
        { name: '🤖 Auto-Role', value: '`!autorole @role` `!autorole remove`' },
        { name: '💡 Suggestions', value: '`!suggest <text>` `!accept <msgID>` `!deny <msgID>`' }
      )
      .setFooter({ text: `Prefix: ${PREFIX}` });
    return message.channel.send({ embeds: [embed] });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // VERIFICATION
  // ══════════════════════════════════════════════════════════════════════════════

  if (command === 'verify') {
    const button = new ButtonBuilder()
      .setCustomId('verify_button')
      .setLabel('✅ Verify to get access')
      .setStyle(ButtonStyle.Success);
    const row = new ActionRowBuilder().addComponents(button);
    return message.channel.send({ content: 'Click the button below to verify.', components: [row] });
  }

  else if (command === 'setup') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');

    const msg = await message.channel.send('⚙️ Setting up verification system...');
    const guild = message.guild;
    await guild.channels.fetch();
    await guild.roles.fetch();

    // 1. Create or find the Verified role
    let verifiedRole = guild.roles.cache.find(r => r.name === 'Verified');
    if (!verifiedRole) {
      verifiedRole = await guild.roles.create({
        name: 'Verified',
        color: 0x57F287,
        reason: 'Verification system setup'
      });
    }

    // 2. Create or find the verify channel
    let verifyChannel = guild.channels.cache.find(
      c => c.type === ChannelType.GuildText && (c.name === 'verify' || c.name === 'verification')
    );
    if (!verifyChannel) {
      verifyChannel = await guild.channels.create({
        name: 'verify',
        type: ChannelType.GuildText,
        permissionOverwrites: [
          { id: guild.roles.everyone, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory], deny: [PermissionsBitField.Flags.SendMessages] },
          { id: verifiedRole, deny: [PermissionsBitField.Flags.ViewChannel] }
        ]
      });
    }

    // 3. Lock ALL other channels so only Verified can see them
    const channels = guild.channels.cache.filter(
      c => c.id !== verifyChannel.id && c.type !== ChannelType.GuildCategory
    );
    for (const [, ch] of channels) {
      await ch.permissionOverwrites.edit(guild.roles.everyone, {
        ViewChannel: false,
        SendMessages: false
      }).catch(() => {});
      await ch.permissionOverwrites.edit(verifiedRole, {
        ViewChannel: true,
        SendMessages: true
      }).catch(() => {});
    }

    // 4. Send the verify button in the verify channel
    const button = new ButtonBuilder()
      .setCustomId('verify_button')
      .setLabel('✅ Verify to get access')
      .setStyle(ButtonStyle.Success);
    const row = new ActionRowBuilder().addComponents(button);
    const embed = new EmbedBuilder()
      .setTitle(`👋 Welcome to ${guild.name}!`)
      .setDescription('Click the button below to verify and unlock all channels.')
      .setColor(0x5865F2);
    await verifyChannel.send({ embeds: [embed], components: [row] });

    msg.edit(`✅ Done! Setup complete:\n• Created/found **Verified** role\n• Created/found **#verify** channel\n• Locked **${channels.size}** channels — only **Verified** members can see them\n• Sent verify button in **#verify**`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // SECURITY COMMANDS
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'securitystatus') {
    const embed = new EmbedBuilder()
      .setTitle('🔐 Security Status')
      .setColor(0x5865F2)
      .addFields(
        { name: '🛑 Anti-Spam', value: security.antiSpam ? '✅ ON' : '❌ OFF', inline: true },
        { name: '🔗 Anti-Links', value: security.antiLinks ? '✅ ON' : '❌ OFF', inline: true },
        { name: '🚨 Anti-Raid', value: security.antiRaid ? '✅ ON' : '❌ OFF', inline: true },
        { name: '🚫 Word Filter', value: security.wordFilter ? '✅ ON' : '❌ OFF', inline: true },
        { name: '📅 New Account Age', value: `${security.newAccountAge} days`, inline: true },
        { name: '📨 Spam Threshold', value: `${security.spamThreshold} msgs / ${security.spamInterval / 1000}s`, inline: true },
        { name: '🚨 Raid Threshold', value: `${security.raidThreshold} joins / ${security.raidInterval / 1000}s`, inline: true },
        { name: '🚫 Banned Words', value: security.bannedWords.length > 0 ? security.bannedWords.join(', ') : 'None', inline: false }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'antispam') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    security.antiSpam = !security.antiSpam;
    message.channel.send(`🛑 Anti-Spam is now **${security.antiSpam ? 'ON ✅' : 'OFF ❌'}**`);
  }

  else if (command === 'antilinks') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    security.antiLinks = !security.antiLinks;
    message.channel.send(`🔗 Anti-Links is now **${security.antiLinks ? 'ON ✅' : 'OFF ❌'}**`);
  }

  else if (command === 'antiraid') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    security.antiRaid = !security.antiRaid;
    message.channel.send(`🚨 Anti-Raid is now **${security.antiRaid ? 'ON ✅' : 'OFF ❌'}**`);
  }

  else if (command === 'wordfilter') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    security.wordFilter = !security.wordFilter;
    message.channel.send(`🚫 Word Filter is now **${security.wordFilter ? 'ON ✅' : 'OFF ❌'}**`);
  }

  else if (command === 'addword') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    const word = args[0];
    if (!word) return message.reply('❌ Usage: `!addword <word>`');
    if (security.bannedWords.includes(word.toLowerCase()))
      return message.reply('⚠️ That word is already in the filter.');
    security.bannedWords.push(word.toLowerCase());
    message.channel.send(`✅ Added **${word}** to the word filter.`);
  }

  else if (command === 'removeword') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    const word = args[0];
    if (!word) return message.reply('❌ Usage: `!removeword <word>`');
    const idx = security.bannedWords.indexOf(word.toLowerCase());
    if (idx === -1) return message.reply('⚠️ That word is not in the filter.');
    security.bannedWords.splice(idx, 1);
    message.channel.send(`✅ Removed **${word}** from the word filter.`);
  }

  else if (command === 'newaccountage') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    const days = parseInt(args[0]);
    if (isNaN(days) || days < 0) return message.reply('❌ Usage: `!newaccountage <days>`');
    security.newAccountAge = days;
    message.channel.send(`✅ New account alert threshold set to **${days}** day(s).`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // CHANNEL MANAGEMENT
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'createchannel') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const name = args[0];
    const type = args[1]?.toLowerCase();
    if (!name) return message.reply('❌ Usage: `!createchannel <name> [text/voice]`');
    const channelType = type === 'voice' ? ChannelType.GuildVoice : ChannelType.GuildText;
    const ch = await message.guild.channels.create({ name, type: channelType });
    message.channel.send(`✅ Created ${type === 'voice' ? 'voice' : 'text'} channel **${ch.name}**`);
  }

  else if (command === 'createvoice') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const name = args.join(' ');
    if (!name) return message.reply('❌ Usage: `!createvoice <name>`');
    const ch = await message.guild.channels.create({ name, type: ChannelType.GuildVoice });
    message.channel.send(`✅ Created voice channel **${ch.name}**`);
  }

  else if (command === 'createcategory') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const name = args.join(' ');
    if (!name) return message.reply('❌ Usage: `!createcategory <name>`');
    const cat = await message.guild.channels.create({ name, type: ChannelType.GuildCategory });
    message.channel.send(`✅ Created category **${cat.name}**`);
  }

  else if (command === 'deletecategory') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const name = args.join(' ');
    if (!name) return message.reply('❌ Usage: `!deletecategory <name>`');
    const cat = message.guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name.toLowerCase() === name.toLowerCase());
    if (!cat) return message.reply('❌ Category not found.');
    await cat.delete();
    message.channel.send(`✅ Deleted category **${name}**`);
  }

  else if (command === 'deletechannel') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const channel = message.mentions.channels.first() || message.channel;
    await channel.delete();
    if (channel.id !== message.channel.id)
      message.channel.send(`✅ Deleted channel **${channel.name}**`);
  }

  else if (command === 'clonechannel') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const channel = message.mentions.channels.first() || message.channel;
    const clone = await channel.clone();
    message.channel.send(`✅ Cloned **${channel.name}** → **${clone.name}**`);
  }

  else if (command === 'renamechannel') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const channel = message.mentions.channels.first();
    const newName = args.slice(1).join('-');
    if (!channel || !newName) return message.reply('❌ Usage: `!renamechannel #channel <new-name>`');
    const old = channel.name;
    await channel.setName(newName);
    message.channel.send(`✅ Renamed **${old}** → **${newName}**`);
  }

  else if (command === 'topic') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const channel = message.mentions.channels.first() || message.channel;
    const topic = channel === message.mentions.channels.first()
      ? args.slice(1).join(' ')
      : args.join(' ');
    if (!topic) return message.reply('❌ Usage: `!topic [#channel] <topic>`');
    await channel.setTopic(topic);
    message.channel.send(`✅ Set topic of **${channel.name}** to: ${topic}`);
  }

  else if (command === 'movechannel') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const channel = message.mentions.channels.first();
    const categoryName = args.slice(1).join(' ');
    if (!channel || !categoryName) return message.reply('❌ Usage: `!movechannel #channel <category-name>`');
    const cat = message.guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name.toLowerCase() === categoryName.toLowerCase());
    if (!cat) return message.reply('❌ Category not found.');
    await channel.setParent(cat.id);
    message.channel.send(`✅ Moved **${channel.name}** to category **${cat.name}**`);
  }

  else if (command === 'channelinfo') {
    const channel = message.mentions.channels.first() || message.channel;
    const embed = new EmbedBuilder()
      .setTitle(`#${channel.name}`)
      .setColor(0x5865F2)
      .addFields(
        { name: 'ID', value: channel.id, inline: true },
        { name: 'Type', value: channel.type.toString(), inline: true },
        { name: 'Topic', value: channel.topic || 'None', inline: false },
        { name: 'NSFW', value: channel.nsfw ? 'Yes' : 'No', inline: true },
        { name: 'Slowmode', value: `${channel.rateLimitPerUser || 0}s`, inline: true },
        { name: 'Created', value: `<t:${Math.floor(channel.createdTimestamp / 1000)}:D>`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'channellist') {
    const categories = message.guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory);
    const uncategorized = message.guild.channels.cache.filter(c =>
      !c.parentId && c.type !== ChannelType.GuildCategory
    );
    let desc = '';
    categories.sort((a, b) => a.position - b.position).forEach(cat => {
      desc += `\n**📁 ${cat.name}**\n`;
      message.guild.channels.cache
        .filter(c => c.parentId === cat.id)
        .sort((a, b) => a.position - b.position)
        .forEach(c => {
          const icon = c.type === ChannelType.GuildVoice ? '🔊' : '#';
          desc += `  ${icon} ${c.name}\n`;
        });
    });
    if (uncategorized.size > 0) {
      desc += '\n**📁 No Category**\n';
      uncategorized.forEach(c => { desc += `  # ${c.name}\n`; });
    }
    const embed = new EmbedBuilder()
      .setTitle(`📋 Channels in ${message.guild.name}`)
      .setDescription(desc.slice(0, 4096) || 'No channels found.')
      .setColor(0x5865F2);
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'createinvite') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.CreateInstantInvite))
      return message.reply('❌ You need **Create Invite** permission.');
    const channel = message.mentions.channels.first() || message.channel;
    const maxAge = parseInt(args[0]) || 86400;
    const maxUses = parseInt(args[1]) || 0;
    const invite = await channel.createInvite({ maxAge, maxUses });
    message.channel.send(`🔗 Invite for **${channel.name}**: ${invite.url}\nExpires in: ${maxAge / 3600}h | Max uses: ${maxUses || '∞'}`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // ROLE MANAGEMENT
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'createrole') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const name = args[0];
    const color = args[1] || null;
    if (!name) return message.reply('❌ Usage: `!createrole <name> [#hex-color]`');
    const role = await message.guild.roles.create({ name, color: color || undefined });
    message.channel.send(`✅ Created role **${role.name}**`);
  }

  else if (command === 'deleterole') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const role = message.mentions.roles.first();
    if (!role) return message.reply('❌ Mention a role to delete.');
    const name = role.name;
    await role.delete();
    message.channel.send(`✅ Deleted role **${name}**`);
  }

  else if (command === 'giverole') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const target = message.mentions.members.first();
    const role = message.mentions.roles.first();
    if (!target || !role) return message.reply('❌ Usage: `!giverole @user @role`');
    await target.roles.add(role);
    message.channel.send(`✅ Gave **${role.name}** to **${target.user.tag}**`);
  }

  else if (command === 'removerole') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const target = message.mentions.members.first();
    const role = message.mentions.roles.first();
    if (!target || !role) return message.reply('❌ Usage: `!removerole @user @role`');
    await target.roles.remove(role);
    message.channel.send(`✅ Removed **${role.name}** from **${target.user.tag}**`);
  }

  else if (command === 'colorrole') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const role = message.mentions.roles.first();
    const color = args[1];
    if (!role || !color) return message.reply('❌ Usage: `!colorrole @role #hex`');
    await role.setColor(color);
    message.channel.send(`✅ Set color of **${role.name}** to **${color}**`);
  }

  else if (command === 'listroles') {
    const roles = message.guild.roles.cache
      .sort((a, b) => b.position - a.position)
      .filter(r => r.id !== message.guild.id)
      .map(r => `• ${r.name} (${r.members.size} members)`)
      .join('\n');
    const embed = new EmbedBuilder()
      .setTitle(`👑 Roles in ${message.guild.name}`)
      .setDescription(roles.slice(0, 4096) || 'No roles.')
      .setColor(0x5865F2);
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'mentionable') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const role = message.mentions.roles.first();
    if (!role) return message.reply('❌ Mention a role.');
    await role.setMentionable(!role.mentionable);
    message.channel.send(`✅ **${role.name}** is now ${role.mentionable ? 'mentionable' : 'not mentionable'}.`);
  }

  else if (command === 'hoist') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    const role = message.mentions.roles.first();
    if (!role) return message.reply('❌ Mention a role.');
    await role.setHoist(!role.hoist);
    message.channel.send(`✅ **${role.name}** is now ${role.hoist ? 'hoisted' : 'not hoisted'}.`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // EMOJI MANAGEMENT
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'addemoji') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuildExpressions))
      return message.reply('❌ You need **Manage Expressions** permission.');
    const name = args[0];
    const url = args[1];
    if (!name || !url) return message.reply('❌ Usage: `!addemoji <name> <image-url>`');
    const emoji = await message.guild.emojis.create({ attachment: url, name });
    message.channel.send(`✅ Added emoji **${emoji.name}** — ${emoji}`);
  }

  else if (command === 'deleteemoji') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuildExpressions))
      return message.reply('❌ You need **Manage Expressions** permission.');
    const name = args[0];
    if (!name) return message.reply('❌ Usage: `!deleteemoji <name>`');
    const emoji = message.guild.emojis.cache.find(e => e.name === name);
    if (!emoji) return message.reply('❌ Emoji not found.');
    await emoji.delete();
    message.channel.send(`✅ Deleted emoji **${name}**`);
  }

  else if (command === 'listemojis') {
    const emojis = message.guild.emojis.cache.map(e => `${e} \`:${e.name}:\``).join(' ');
    const embed = new EmbedBuilder()
      .setTitle(`😀 Emojis in ${message.guild.name}`)
      .setDescription(emojis.slice(0, 4096) || 'No custom emojis.')
      .setColor(0x5865F2);
    message.channel.send({ embeds: [embed] });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // SERVER MANAGEMENT
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'renameserver') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const name = args.join(' ');
    if (!name) return message.reply('❌ Usage: `!renameserver <new name>`');
    const old = message.guild.name;
    await message.guild.setName(name);
    message.channel.send(`✅ Renamed server **${old}** → **${name}**`);
  }

  else if (command === 'copyserver') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels) ||
        !message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Channels** and **Manage Roles** permissions.');

    const sourceId = args[0];
    if (!sourceId) return message.reply('❌ Usage: `!copyserver <serverID>`\nThe bot must be in that server.');

    const sourceGuild = client.guilds.cache.get(sourceId);
    if (!sourceGuild) return message.reply('❌ Bot is not in that server, or the ID is wrong.');

    const msg = await message.channel.send(`⏳ Copying structure from **${sourceGuild.name}**...`);
    const guild = message.guild;

    await sourceGuild.channels.fetch();
    await sourceGuild.roles.fetch();

    // Copy roles
    const roles = sourceGuild.roles.cache
      .filter(r => r.id !== sourceGuild.id)
      .sort((a, b) => a.position - b.position);

    for (const [, role] of roles) {
      await guild.roles.create({
        name: role.name,
        color: role.color,
        hoist: role.hoist,
        mentionable: role.mentionable,
        permissions: role.permissions
      }).catch(() => {});
    }

    // Copy categories
    const catMap = new Map();
    const categories = sourceGuild.channels.cache
      .filter(c => c.type === ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position);

    for (const [id, cat] of categories) {
      const newCat = await guild.channels.create({
        name: cat.name,
        type: ChannelType.GuildCategory
      }).catch(() => null);
      if (newCat) catMap.set(id, newCat.id);
    }

    // Copy channels
    const channels = sourceGuild.channels.cache
      .filter(c => c.type !== ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position);

    for (const [, ch] of channels) {
      await guild.channels.create({
        name: ch.name,
        type: ch.type,
        topic: ch.topic || undefined,
        nsfw: ch.nsfw || false,
        parent: ch.parentId ? catMap.get(ch.parentId) : undefined,
        rateLimitPerUser: ch.rateLimitPerUser || 0
      }).catch(() => {});
    }

    msg.edit(`✅ Copied from **${sourceGuild.name}**:\n• **${roles.size}** roles\n• **${categories.size}** categories\n• **${channels.size}** channels`);
  }

  else if (command === 'cloneserver') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels) ||
        !message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Channels** and **Manage Roles** permissions.');

    const sourceId = args[0];
    if (!sourceId) return message.reply('❌ Usage: `!cloneserver <serverID>`\nThe bot must be in that server. Get the server ID by right-clicking the server icon.');

    const sourceGuild = client.guilds.cache.get(sourceId);
    if (!sourceGuild) return message.reply('❌ Bot is not in that server or the ID is wrong.\nMake sure you invited the bot to the server you want to clone, then try again.');

    const destGuild = message.guild;
    const msg = await message.channel.send(`⏳ Cloning **${sourceGuild.name}** → **${destGuild.name}**... this may take a while.`);

    let rolesCreated = 0, catsCreated = 0, chCreated = 0, errors = [];

    await sourceGuild.channels.fetch();
    await sourceGuild.roles.fetch();

    // ── 1. Copy roles from source server ──
    const roleMap = new Map();
    const roles = [...sourceGuild.roles.cache
      .filter(r => r.id !== sourceGuild.id && !r.managed)
      .sort((a, b) => a.position - b.position).values()];

    for (const role of roles) {
      try {
        const newRole = await destGuild.roles.create({
          name: role.name,
          color: role.color,
          hoist: role.hoist,
          mentionable: role.mentionable,
          permissions: role.permissions
        });
        roleMap.set(role.id, newRole.id);
        rolesCreated++;
      } catch (e) {
        errors.push(`Role "${role.name}": ${e.message}`);
      }
    }

    await msg.edit(`⏳ Copied **${rolesCreated}** roles. Copying categories...`);

    // ── 2. Copy categories with permission overwrites ──
    const catMap = new Map();
    const categories = [...sourceGuild.channels.cache
      .filter(c => c.type === ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position).values()];

    for (const cat of categories) {
      try {
        const overwrites = [...cat.permissionOverwrites.cache.values()].map(ow => ({
          id: roleMap.get(ow.id) || destGuild.id,
          allow: ow.allow,
          deny: ow.deny,
          type: ow.type
        }));
        const newCat = await destGuild.channels.create({
          name: cat.name,
          type: ChannelType.GuildCategory,
          permissionOverwrites: overwrites
        });
        catMap.set(cat.id, newCat.id);
        catsCreated++;
      } catch (e) {
        errors.push(`Category "${cat.name}": ${e.message}`);
      }
    }

    await msg.edit(`⏳ Copied **${catsCreated}** categories. Copying channels...`);

    // ── 3. Copy all channels with full settings ──
    const channels = [...sourceGuild.channels.cache
      .filter(c => c.type !== ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position).values()];

    for (const ch of channels) {
      try {
        const overwrites = [...ch.permissionOverwrites.cache.values()].map(ow => ({
          id: roleMap.get(ow.id) || destGuild.id,
          allow: ow.allow,
          deny: ow.deny,
          type: ow.type
        }));
        const opts = {
          name: ch.name,
          type: ch.type,
          nsfw: ch.nsfw || false,
          permissionOverwrites: overwrites
        };
        if (ch.parentId && catMap.has(ch.parentId)) opts.parent = catMap.get(ch.parentId);
        if (ch.topic) opts.topic = ch.topic;
        if (ch.rateLimitPerUser) opts.rateLimitPerUser = ch.rateLimitPerUser;
        if (ch.bitrate) opts.bitrate = ch.bitrate;
        if (ch.userLimit) opts.userLimit = ch.userLimit;
        await destGuild.channels.create(opts);
        chCreated++;
      } catch (e) {
        errors.push(`Channel "${ch.name}": ${e.message}`);
      }
    }

    const errLine = errors.length ? `\n⚠️ **${errors.length}** items failed (bot may lack permissions for some)` : '\n✅ No errors!';
    await msg.edit(`✅ **Clone complete! Copied from ${sourceGuild.name}:**\n> 🎭 **${rolesCreated}** roles\n> 📁 **${catsCreated}** categories\n> 💬 **${chCreated}** channels${errLine}`);
  }

  else if (command === 'memberlist') {
    await message.guild.members.fetch();
    const members = message.guild.members.cache
      .filter(m => !m.user.bot)
      .map(m => `• ${m.user.tag}`)
      .join('\n');
    const embed = new EmbedBuilder()
      .setTitle(`👥 Members (${message.guild.memberCount})`)
      .setDescription(members.slice(0, 4096) || 'No members.')
      .setColor(0x5865F2);
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'servers') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    const list = client.guilds.cache.map(g => `• **${g.name}** — ID: \`${g.id}\` (${g.memberCount} members)`).join('\n');
    const embed = new EmbedBuilder()
      .setTitle(`🌐 Servers the bot is in (${client.guilds.cache.size})`)
      .setDescription(list || 'None')
      .setColor(0x5865F2)
      .setFooter({ text: 'Use !cloneserver <ID> to clone one of these servers into this one.' });
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'botcount') {
    await message.guild.members.fetch();
    const bots = message.guild.members.cache.filter(m => m.user.bot).size;
    message.channel.send(`🤖 There are **${bots}** bots in this server.`);
  }

  else if (command === 'channelcount') {
    const text = message.guild.channels.cache.filter(c => c.type === ChannelType.GuildText).size;
    const voice = message.guild.channels.cache.filter(c => c.type === ChannelType.GuildVoice).size;
    const cats = message.guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory).size;
    message.channel.send(`📊 Channels: **${text}** text | **${voice}** voice | **${cats}** categories`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // MODERATION COMMANDS
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'kick') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.KickMembers))
      return message.reply('❌ You need **Kick Members** permission.');
    const target = message.mentions.members.first();
    if (!target) return message.reply('❌ Mention a user to kick.');
    const reason = args.slice(1).join(' ') || 'No reason provided';
    if (!target.kickable) return message.reply('❌ I cannot kick that user.');
    await target.kick(reason);
    message.channel.send(`✅ Kicked **${target.user.tag}** — Reason: ${reason}`);
  }

  else if (command === 'ban') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.BanMembers))
      return message.reply('❌ You need **Ban Members** permission.');
    const target = message.mentions.members.first();
    if (!target) return message.reply('❌ Mention a user to ban.');
    const reason = args.slice(1).join(' ') || 'No reason provided';
    if (!target.bannable) return message.reply('❌ I cannot ban that user.');
    await target.ban({ reason });
    message.channel.send(`✅ Banned **${target.user.tag}** — Reason: ${reason}`);
  }

  else if (command === 'unban') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.BanMembers))
      return message.reply('❌ You need **Ban Members** permission.');
    const userId = args[0];
    if (!userId) return message.reply('❌ Provide a user ID to unban.');
    await message.guild.members.unban(userId).catch(() => null);
    message.channel.send(`✅ Unbanned user ID **${userId}**.`);
  }

  else if (command === 'timeout') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers))
      return message.reply('❌ You need **Timeout Members** permission.');
    const target = message.mentions.members.first();
    if (!target) return message.reply('❌ Mention a user to timeout.');
    const minutes = parseInt(args[1]) || 10;
    const reason = args.slice(2).join(' ') || 'No reason provided';
    await target.timeout(minutes * 60 * 1000, reason);
    message.channel.send(`✅ Timed out **${target.user.tag}** for ${minutes} minute(s) — ${reason}`);
  }

  else if (command === 'untimeout') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers))
      return message.reply('❌ You need **Timeout Members** permission.');
    const target = message.mentions.members.first();
    if (!target) return message.reply('❌ Mention a user.');
    await target.timeout(null);
    message.channel.send(`✅ Removed timeout from **${target.user.tag}**.`);
  }

  else if (command === 'purge') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageMessages))
      return message.reply('❌ You need **Manage Messages** permission.');
    const amount = parseInt(args[0]);
    if (!amount || amount < 1 || amount > 100) return message.reply('❌ Provide a number between 1–100.');
    await message.channel.bulkDelete(amount + 1, true);
    const m = await message.channel.send(`✅ Deleted **${amount}** message(s).`);
    setTimeout(() => m.delete().catch(() => {}), 3000);
  }

  else if (command === 'warn') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers))
      return message.reply('❌ You need **Moderate Members** permission.');
    const target = message.mentions.users.first();
    if (!target) return message.reply('❌ Mention a user to warn.');
    const reason = args.slice(1).join(' ') || 'No reason provided';
    if (!warnings.has(message.guild.id)) warnings.set(message.guild.id, new Collection());
    const gw = warnings.get(message.guild.id);
    if (!gw.has(target.id)) gw.set(target.id, []);
    gw.get(target.id).push(reason);
    message.channel.send(`⚠️ Warned **${target.tag}** — ${reason} (Total: ${gw.get(target.id).length})`);
  }

  else if (command === 'warnings') {
    const target = message.mentions.users.first();
    if (!target) return message.reply('❌ Mention a user.');
    const gw = warnings.get(message.guild.id);
    const uw = gw?.get(target.id);
    if (!uw || uw.length === 0) return message.channel.send(`✅ **${target.tag}** has no warnings.`);
    const embed = new EmbedBuilder()
      .setTitle(`⚠️ Warnings for ${target.tag}`)
      .setColor(0xFFA500)
      .setDescription(uw.map((r, i) => `**${i + 1}.** ${r}`).join('\n'));
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'clearwarnings') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers))
      return message.reply('❌ You need **Moderate Members** permission.');
    const target = message.mentions.users.first();
    if (!target) return message.reply('❌ Mention a user.');
    const gw = warnings.get(message.guild.id);
    if (gw) gw.delete(target.id);
    message.channel.send(`✅ Cleared all warnings for **${target.tag}**.`);
  }

  else if (command === 'slowmode') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const seconds = parseInt(args[0]);
    if (isNaN(seconds) || seconds < 0 || seconds > 21600) return message.reply('❌ Provide seconds 0–21600.');
    await message.channel.setRateLimitPerUser(seconds);
    message.channel.send(seconds === 0 ? '✅ Slowmode disabled.' : `✅ Slowmode set to **${seconds}s**.`);
  }

  else if (command === 'lock') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: false });
    message.channel.send('🔒 Channel locked.');
  }

  else if (command === 'unlock') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: null });
    message.channel.send('🔓 Channel unlocked.');
  }

  else if (command === 'nick') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageNicknames))
      return message.reply('❌ You need **Manage Nicknames** permission.');
    const target = message.mentions.members.first();
    if (!target) return message.reply('❌ Mention a user.');
    const nick = args.slice(1).join(' ') || null;
    await target.setNickname(nick);
    message.channel.send(nick ? `✅ Nicknamed **${target.user.tag}** → **${nick}**` : `✅ Reset nickname of **${target.user.tag}**`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // INFO COMMANDS
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'ping') {
    const sent = await message.channel.send('🏓 Pinging...');
    sent.edit(`🏓 Pong! Latency: **${sent.createdTimestamp - message.createdTimestamp}ms** | API: **${client.ws.ping}ms**`);
  }

  else if (command === 'serverinfo') {
    const g = message.guild;
    await g.members.fetch();
    const embed = new EmbedBuilder()
      .setTitle(g.name)
      .setThumbnail(g.iconURL())
      .setColor(0x5865F2)
      .addFields(
        { name: 'Owner', value: `<@${g.ownerId}>`, inline: true },
        { name: 'Members', value: `${g.memberCount}`, inline: true },
        { name: 'Channels', value: `${g.channels.cache.size}`, inline: true },
        { name: 'Roles', value: `${g.roles.cache.size}`, inline: true },
        { name: 'Boosts', value: `${g.premiumSubscriptionCount}`, inline: true },
        { name: 'Created', value: `<t:${Math.floor(g.createdTimestamp / 1000)}:D>`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'userinfo') {
    const target = message.mentions.members.first() || message.member;
    const u = await target.user.fetch(); // fetch full user for banner/accent color
    const member = target;

    const roles = member.roles.cache
      .filter(r => r.id !== message.guild.id)
      .sort((a, b) => b.position - a.position);

    const topRole = roles.first();
    const permissions = member.permissions.toArray()
      .map(p => p.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase()))
      .slice(0, 5)
      .join(', ');

    const accountAge = Math.floor((Date.now() - u.createdTimestamp) / (1000 * 60 * 60 * 24));
    const joinAge = Math.floor((Date.now() - member.joinedTimestamp) / (1000 * 60 * 60 * 24));

    const flags = u.flags?.toArray() || [];
    const badgeMap = {
      Staff: '👨‍💼 Discord Staff',
      Partner: '🤝 Partner',
      Hypesquad: '🏠 HypeSquad Events',
      BugHunterLevel1: '🐛 Bug Hunter',
      BugHunterLevel2: '🐛 Bug Hunter Gold',
      HypeSquadOnlineHouse1: '🏠 House Bravery',
      HypeSquadOnlineHouse2: '🏠 House Brilliance',
      HypeSquadOnlineHouse3: '🏠 House Balance',
      PremiumEarlySupporter: '⭐ Early Supporter',
      VerifiedDeveloper: '🤖 Verified Bot Dev',
      ActiveDeveloper: '👨‍💻 Active Developer',
    };
    const badges = flags.map(f => badgeMap[f] || f).join(', ') || 'None';

    const embed = new EmbedBuilder()
      .setTitle(`${u.tag} ${u.bot ? '🤖' : ''}`)
      .setThumbnail(u.displayAvatarURL({ size: 256 }))
      .setColor(topRole?.color || 0x5865F2)
      .addFields(
        { name: '🪪 User ID', value: u.id, inline: true },
        { name: '📛 Nickname', value: member.nickname || 'None', inline: true },
        { name: '🤖 Bot', value: u.bot ? 'Yes' : 'No', inline: true },
        { name: '📅 Account Created', value: `<t:${Math.floor(u.createdTimestamp / 1000)}:F>\n(${accountAge} days ago)`, inline: true },
        { name: '📥 Joined Server', value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:F>\n(${joinAge} days ago)`, inline: true },
        { name: '🎨 Accent Color', value: u.accentColor ? `#${u.accentColor.toString(16).padStart(6, '0')}` : 'None', inline: true },
        { name: '👑 Top Role', value: topRole ? `${topRole}` : 'None', inline: true },
        { name: '🔢 Role Count', value: `${roles.size}`, inline: true },
        { name: '⏰ Boosting Since', value: member.premiumSince ? `<t:${Math.floor(member.premiumSinceTimestamp / 1000)}:D>` : 'Not boosting', inline: true },
        { name: '🏅 Badges', value: badges, inline: false },
        { name: '🔑 Key Permissions', value: permissions || 'None', inline: false },
        { name: `📋 Roles (${roles.size})`, value: roles.map(r => `${r}`).slice(0, 20).join(' ') || 'None', inline: false }
      )
      .setImage(u.bannerURL({ size: 512 }) || null)
      .setFooter({ text: `Requested by ${message.author.tag}` })
      .setTimestamp();

    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'avatar') {
    const target = message.mentions.users.first() || message.author;
    const embed = new EmbedBuilder()
      .setTitle(`${target.tag}'s Avatar`)
      .setImage(target.displayAvatarURL({ size: 512 }))
      .setColor(0x5865F2);
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'roleinfo') {
    const role = message.mentions.roles.first();
    if (!role) return message.reply('❌ Mention a role.');
    const embed = new EmbedBuilder()
      .setTitle(role.name)
      .setColor(role.color || 0x5865F2)
      .addFields(
        { name: 'ID', value: role.id, inline: true },
        { name: 'Color', value: role.hexColor, inline: true },
        { name: 'Members', value: `${role.members.size}`, inline: true },
        { name: 'Mentionable', value: role.mentionable ? 'Yes' : 'No', inline: true },
        { name: 'Hoisted', value: role.hoist ? 'Yes' : 'No', inline: true },
        { name: 'Created', value: `<t:${Math.floor(role.createdTimestamp / 1000)}:D>`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'botinfo') {
    const embed = new EmbedBuilder()
      .setTitle(client.user.tag)
      .setThumbnail(client.user.displayAvatarURL())
      .setColor(0x5865F2)
      .addFields(
        { name: 'Servers', value: `${client.guilds.cache.size}`, inline: true },
        { name: 'Users', value: `${client.users.cache.size}`, inline: true },
        { name: 'Uptime', value: `${Math.floor(client.uptime / 60000)} min`, inline: true },
        { name: 'Ping', value: `${client.ws.ping}ms`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // FUN COMMANDS
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === '8ball') {
    const responses = ['It is certain.', 'It is decidedly so.', 'Without a doubt.', 'Yes, definitely.',
      'You may rely on it.', 'As I see it, yes.', 'Most likely.', 'Outlook good.', 'Yes.',
      'Signs point to yes.', 'Reply hazy, try again.', 'Ask again later.',
      'Better not tell you now.', 'Cannot predict now.', 'Concentrate and ask again.',
      "Don't count on it.", 'My reply is no.', 'My sources say no.',
      'Outlook not so good.', 'Very doubtful.'];
    const q = args.join(' ');
    if (!q) return message.reply('❌ Ask a question!');
    message.channel.send(`🎱 **Q:** ${q}\n**A:** ${responses[Math.floor(Math.random() * responses.length)]}`);
  }

  else if (command === 'coinflip') {
    message.channel.send(`🪙 **${Math.random() < 0.5 ? 'Heads' : 'Tails'}**!`);
  }

  else if (command === 'dice') {
    const sides = parseInt(args[0]) || 6;
    message.channel.send(`🎲 You rolled a **${Math.floor(Math.random() * sides) + 1}** (d${sides})`);
  }

  else if (command === 'joke') {
    const jokes = [
      "Why don't scientists trust atoms? Because they make up everything.",
      "Why do programmers prefer dark mode? Because light attracts bugs.",
      "A SQL query walks into a bar and asks two tables: 'Can I join you?'",
      "I told my wife she should embrace her mistakes. She gave me a hug.",
      "Why did the scarecrow win an award? He was outstanding in his field.",
      "How many programmers does it take to change a light bulb? None, that's a hardware problem."
    ];
    message.channel.send(`😂 ${jokes[Math.floor(Math.random() * jokes.length)]}`);
  }

  else if (command === 'rps') {
    const choice = args[0]?.toLowerCase();
    const options = ['rock', 'paper', 'scissors'];
    if (!options.includes(choice)) return message.reply('❌ Choose rock, paper, or scissors.');
    const bot = options[Math.floor(Math.random() * 3)];
    const wins = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
    const result = choice === bot ? '🤝 Tie!' : wins[choice] === bot ? '🎉 You win!' : '😔 You lose!';
    message.channel.send(`You: **${choice}** | Me: **${bot}** — ${result}`);
  }

  else if (command === 'say') {
    if (!args.length) return message.reply('❌ Provide a message.');
    await message.delete().catch(() => {});
    message.channel.send(args.join(' '));
  }

  else if (command === 'reverse') {
    const text = args.join(' ');
    if (!text) return message.reply('❌ Provide text.');
    message.channel.send(`🔄 ${text.split('').reverse().join('')}`);
  }

  else if (command === 'mock') {
    const text = args.join(' ');
    if (!text) return message.reply('❌ Provide text.');
    message.channel.send(text.split('').map((c, i) => i % 2 === 0 ? c.toLowerCase() : c.toUpperCase()).join(''));
  }

  else if (command === 'emojify') {
    const text = args.join(' ');
    if (!text) return message.reply('❌ Provide text.');
    const out = text.split('').map(c => {
      if (/[a-zA-Z]/.test(c)) return `:regional_indicator_${c.toLowerCase()}: `;
      if (c === ' ') return '   ';
      return c;
    }).join('');
    message.channel.send(out.slice(0, 2000));
  }

  else if (command === 'ship') {
    const u1 = message.mentions.users.first();
    const u2 = message.mentions.users.at(1) || message.author;
    if (!u1) return message.reply('❌ Mention at least one user.');
    const pct = Math.floor(Math.random() * 101);
    const bar = '█'.repeat(Math.floor(pct / 10)) + '░'.repeat(10 - Math.floor(pct / 10));
    message.channel.send(`💕 **${u1.username}** + **${u2.username}**\n[${bar}] **${pct}%**`);
  }

  else if (command === 'rate') {
    const thing = args.join(' ');
    if (!thing) return message.reply('❌ Provide something to rate.');
    message.channel.send(`⭐ I rate **${thing}** a **${Math.floor(Math.random() * 11)}/10**`);
  }

  else if (command === 'roast') {
    const target = message.mentions.users.first() || message.author;
    const roasts = [
      `${target.username}, you're the reason the mute button was invented.`,
      `${target.username}, I've seen better decisions in a coin toss.`,
      `${target.username}, you bring everyone joy when you leave the room.`,
      `${target.username}, you're not stupid; you just have bad luck thinking.`,
      `${target.username}, I'd agree with you but then we'd both be wrong.`
    ];
    message.channel.send(`🔥 ${roasts[Math.floor(Math.random() * roasts.length)]}`);
  }

  else if (command === 'compliment') {
    const target = message.mentions.users.first() || message.author;
    const compliments = [
      `${target.username}, you light up every room! ✨`,
      `${target.username}, you make the world a better place! 🌟`,
      `${target.username}, you are genuinely one of a kind! 🦄`,
      `${target.username}, the world is lucky to have you! 🌍`
    ];
    message.channel.send(compliments[Math.floor(Math.random() * compliments.length)]);
  }

  else if (command === 'wouldyourather') {
    const scenarios = [
      'Would you rather fly or be invisible?',
      'Would you rather have unlimited money or unlimited time?',
      'Would you rather fight 100 duck-sized horses or 1 horse-sized duck?',
      'Would you rather know how you die or when you die?',
      'Would you rather have no internet or no phone for a year?'
    ];
    message.channel.send(`🤔 ${scenarios[Math.floor(Math.random() * scenarios.length)]}`);
  }

  else if (command === 'circle') {
    const radius = parseFloat(args[0]);
    if (isNaN(radius) || radius <= 0) return message.reply('❌ Usage: `!circle <radius>`');
    const area = (Math.PI * radius ** 2).toFixed(4);
    const circumference = (2 * Math.PI * radius).toFixed(4);
    const diameter = (2 * radius).toFixed(4);
    const embed = new EmbedBuilder()
      .setTitle(`⭕ Circle — Radius: ${radius}`)
      .setColor(0x5865F2)
      .addFields(
        { name: 'Diameter', value: `${diameter}`, inline: true },
        { name: 'Circumference', value: `${circumference}`, inline: true },
        { name: 'Area', value: `${area}`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'fibonacci' || command === 'fibo') {
    const n = parseInt(args[0]);
    if (isNaN(n) || n < 1 || n > 70) return message.reply('❌ Provide a number between 1 and 70.');
    let a = 0n, b = 1n;
    const seq = [a, b];
    for (let i = 2; i < n; i++) { const c = a + b; a = b; b = c; seq.push(b); }
    const result = seq.slice(0, n);
    message.channel.send(`🔢 **Fibonacci (${n} numbers):**\n${result.join(', ')}`);
  }

  else if (command === 'trivia') {
    const questions = [
      { q: 'What is the capital of France?', a: 'Paris' },
      { q: 'How many sides does a hexagon have?', a: '6' },
      { q: 'What planet is closest to the Sun?', a: 'Mercury' },
      { q: 'What is the chemical symbol for gold?', a: 'Au' },
      { q: 'Who wrote Romeo and Juliet?', a: 'Shakespeare' },
      { q: 'What year did World War II end?', a: '1945' }
    ];
    const chosen = questions[Math.floor(Math.random() * questions.length)];
    await message.channel.send(`❓ **Trivia:** ${chosen.q}\n*15 seconds to answer!*`);
    const collector = message.channel.createMessageCollector({
      filter: m => m.author.id === message.author.id,
      time: 15000, max: 1
    });
    collector.on('collect', m => {
      m.content.toLowerCase().includes(chosen.a.toLowerCase())
        ? m.reply('✅ Correct!')
        : m.reply(`❌ Wrong! The answer was **${chosen.a}**.`);
    });
    collector.on('end', collected => {
      if (collected.size === 0) message.channel.send(`⏰ Time's up! Answer: **${chosen.a}**.`);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // UTILITY COMMANDS
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'poll') {
    const question = args.join(' ');
    if (!question) return message.reply('❌ Provide a question.');
    const embed = new EmbedBuilder()
      .setTitle('📊 Poll')
      .setDescription(question)
      .setColor(0x5865F2)
      .setFooter({ text: `Poll by ${message.author.tag}` });
    const msg = await message.channel.send({ embeds: [embed] });
    await msg.react('👍');
    await msg.react('👎');
    await msg.react('🤷');
  }

  else if (command === 'afk') {
    const reason = args.join(' ') || 'AFK';
    afkUsers.set(message.author.id, reason);
    message.reply(`💤 AFK set: **${reason}**`);
  }

  else if (command === 'announce') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageMessages))
      return message.reply('❌ You need **Manage Messages** permission.');
    const text = args.join(' ');
    if (!text) return message.reply('❌ Provide an announcement.');
    const embed = new EmbedBuilder()
      .setTitle('📢 Announcement')
      .setDescription(text)
      .setColor(0xFFA500)
      .setFooter({ text: `By ${message.author.tag}` });
    await message.delete().catch(() => {});
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'calc') {
    const expr = args.join(' ');
    if (!expr) return message.reply('❌ Provide a math expression.');
    try {
      const result = Function(`'use strict'; return (${expr.replace(/[^0-9+\-*/().% ]/g, '')})`)();
      message.channel.send(`🧮 **${expr}** = **${result}**`);
    } catch {
      message.reply('❌ Invalid expression.');
    }
  }

  else if (command === 'base64') {
    const text = args.join(' ');
    if (!text) return message.reply('❌ Provide text to encode.');
    message.channel.send(`🔐 \`${Buffer.from(text).toString('base64')}\``);
  }

  else if (command === 'decode64') {
    const text = args.join(' ');
    if (!text) return message.reply('❌ Provide base64 to decode.');
    try {
      message.channel.send(`🔓 ${Buffer.from(text, 'base64').toString('utf8')}`);
    } catch {
      message.reply('❌ Invalid base64.');
    }
  }

  else if (command === 'invites') {
    const target = message.mentions.users.first() || message.author;
    try {
      const invites = await message.guild.invites.fetch();
      const userInvites = invites.filter(i => i.inviter?.id === target.id);
      const totalUses = userInvites.reduce((acc, i) => acc + (i.uses || 0), 0);
      const embed = new EmbedBuilder()
        .setTitle(`📨 Invites for ${target.tag}`)
        .setColor(0x5865F2)
        .setThumbnail(target.displayAvatarURL())
        .addFields(
          { name: 'Total Invites Created', value: `${userInvites.size}`, inline: true },
          { name: 'Total Members Invited', value: `${totalUses}`, inline: true }
        );
      if (userInvites.size > 0) {
        const list = userInvites.map(i => `\`${i.code}\` — ${i.uses} uses`).join('\n');
        embed.addFields({ name: 'Active Invite Links', value: list.slice(0, 1024) });
      }
      message.channel.send({ embeds: [embed] });
    } catch {
      message.reply('❌ Could not fetch invites. Make sure the bot has **Manage Server** permission.');
    }
  }

  else if (command === 'setsnapchat') {
    const username = args[0];
    if (!username) return message.reply('❌ Usage: `!setsnapchat <username>`');
    snapchats.set(message.author.id, username);
    message.reply(`👻 Your Snapchat has been set to **${username}**`);
  }

  else if (command === 'removesnapchat') {
    if (!snapchats.has(message.author.id)) return message.reply('❌ You have no Snapchat set.');
    snapchats.delete(message.author.id);
    message.reply('✅ Your Snapchat username has been removed.');
  }

  else if (command === 'snapchat') {
    const target = message.mentions.users.first() || message.author;
    const username = snapchats.get(target.id);
    if (!username) return message.reply(`❌ **${target.username}** hasn't set a Snapchat username.`);
    const embed = new EmbedBuilder()
      .setTitle(`👻 ${target.username}'s Snapchat`)
      .setColor(0xFFFC00)
      .setThumbnail(target.displayAvatarURL())
      .addFields(
        { name: 'Username', value: `**${username}**`, inline: true },
        { name: 'Add on Snapchat', value: `[Click here](https://www.snapchat.com/add/${username})`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'snaplist') {
    if (snapchats.size === 0) return message.reply('❌ Nobody has set a Snapchat username yet.');
    const list = [];
    for (const [userId, username] of snapchats) {
      const user = await client.users.fetch(userId).catch(() => null);
      if (user) list.push(`• **${user.username}** → \`${username}\``);
    }
    const embed = new EmbedBuilder()
      .setTitle('👻 Snapchat List')
      .setColor(0xFFFC00)
      .setDescription(list.join('\n').slice(0, 4096));
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'remind') {
    const minutes = parseInt(args[0]);
    const reminder = args.slice(1).join(' ');
    if (!minutes || !reminder) return message.reply('❌ Usage: `!remind <minutes> <message>`');
    message.reply(`⏰ Reminding you in **${minutes}** minute(s)!`);
    setTimeout(() => {
      message.author.send(`⏰ Reminder: **${reminder}**`).catch(() => {
        message.channel.send(`⏰ ${message.author}, Reminder: **${reminder}**`);
      });
    }, minutes * 60 * 1000);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // GIVEAWAY SYSTEM
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'giveaway') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const time = parseInt(args[0]);
    const winners = parseInt(args[1]);
    const prize = args.slice(2).join(' ');
    if (!time || !winners || !prize)
      return message.reply('❌ Usage: `!giveaway <minutes> <winners> <prize>`\nExample: `!giveaway 60 1 Nitro`');
    const endsAt = Date.now() + time * 60 * 1000;
    const embed = new EmbedBuilder()
      .setTitle('🎉 GIVEAWAY 🎉')
      .setDescription(`**${prize}**\n\nReact with 🎉 to enter!\n\n**Winners:** ${winners}\n**Ends:** <t:${Math.floor(endsAt / 1000)}:R>`)
      .setColor(0xFF73FA)
      .setFooter({ text: `${winners} winner(s) • Ends in ${time} minute(s)` })
      .setTimestamp(endsAt);
    const msg = await message.channel.send({ embeds: [embed] });
    await msg.react('🎉');
    giveaways.set(msg.id, { prize, winners, endsAt, channelId: message.channel.id, ended: false });
    message.reply(`✅ Giveaway started! Ends in **${time}** minute(s).`);
    setTimeout(async () => {
      const gw = giveaways.get(msg.id);
      if (!gw || gw.ended) return;
      gw.ended = true;
      try {
        const fetchedMsg = await message.channel.messages.fetch(msg.id);
        const reaction = fetchedMsg.reactions.cache.get('🎉');
        const users = await reaction.users.fetch();
        const valid = users.filter(u => !u.bot);
        if (valid.size === 0) {
          const endEmbed = new EmbedBuilder().setTitle('🎉 Giveaway Ended').setDescription(`**${gw.prize}**\n\nNo valid entries.`).setColor(0xFF73FA);
          return fetchedMsg.edit({ embeds: [endEmbed] });
        }
        const picked = valid.random(Math.min(gw.winners, valid.size));
        const winnerMentions = picked.map(u => `<@${u.id}>`).join(', ');
        const endEmbed = new EmbedBuilder()
          .setTitle('🎉 Giveaway Ended')
          .setDescription(`**${gw.prize}**\n\n🏆 Winner(s): ${winnerMentions}`)
          .setColor(0xFF73FA).setTimestamp();
        await fetchedMsg.edit({ embeds: [endEmbed] });
        message.channel.send(`🎉 Congratulations ${winnerMentions}! You won **${gw.prize}**!`);
        giveaways.set(msg.id, { ...gw, winnerIds: picked.map(u => u.id) });
      } catch {}
    }, time * 60 * 1000);
  }

  else if (command === 'rerollgiveaway') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const msgId = args[0];
    if (!msgId) return message.reply('❌ Usage: `!rerollgiveaway <messageID>`');
    const gw = giveaways.get(msgId);
    if (!gw || !gw.ended) return message.reply('❌ Giveaway not found or not ended yet.');
    try {
      const fetchedMsg = await message.channel.messages.fetch(msgId);
      const reaction = fetchedMsg.reactions.cache.get('🎉');
      const users = await reaction.users.fetch();
      const valid = users.filter(u => !u.bot);
      if (valid.size === 0) return message.reply('❌ No valid entries to reroll.');
      const picked = valid.random(Math.min(gw.winners, valid.size));
      const winnerMentions = picked.map(u => `<@${u.id}>`).join(', ');
      message.channel.send(`🔁 Reroll! New winner(s): ${winnerMentions}! Congratulations!`);
    } catch {
      message.reply('❌ Could not fetch the giveaway message.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // TICKET SYSTEM
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'ticket') {
    const existing = [...tickets.values()].find(t => t.userId === message.author.id && t.open);
    if (existing) return message.reply(`❌ You already have an open ticket! Check your channels.`);
    const guild = message.guild;
    const supportRole = guild.roles.cache.find(r => r.name === 'Support' || r.name === 'Staff' || r.name === 'Moderator');
    const ticketChannel = await guild.channels.create({
      name: `ticket-${message.author.username.toLowerCase()}`,
      type: ChannelType.GuildText,
      topic: `Ticket for ${message.author.tag}`,
      permissionOverwrites: [
        { id: guild.id, deny: [PermissionsBitField.Flags.ViewChannel] },
        { id: message.author.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] },
        { id: client.user.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] },
        ...(supportRole ? [{ id: supportRole.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] }] : [])
      ]
    });
    tickets.set(ticketChannel.id, { userId: message.author.id, open: true });
    const closeBtn = new ButtonBuilder().setCustomId('close_ticket').setLabel('🔒 Close Ticket').setStyle(ButtonStyle.Danger);
    const row = new ActionRowBuilder().addComponents(closeBtn);
    const embed = new EmbedBuilder()
      .setTitle('🎫 Support Ticket')
      .setDescription(`Welcome <@${message.author.id}>! Describe your issue and staff will assist you.\n\nClick **Close Ticket** when resolved.`)
      .setColor(0x5865F2).setTimestamp();
    await ticketChannel.send({ embeds: [embed], components: [row] });
    message.reply(`✅ Ticket created! Go to ${ticketChannel}`);
  }

  else if (command === 'closeticket') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return message.reply('❌ You need **Manage Channels** permission.');
    const ticket = tickets.get(message.channel.id);
    if (!ticket) return message.reply('❌ This is not a ticket channel.');
    tickets.delete(message.channel.id);
    message.channel.send('🔒 Closing ticket in 5 seconds...');
    setTimeout(() => message.channel.delete().catch(() => {}), 5000);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // LEVELING / XP
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'level') {
    const target = message.mentions.users.first() || message.author;
    const data = xpData.get(target.id) || { xp: 0, level: 0 };
    const nextLevelXp = (data.level + 1) * 100;
    const embed = new EmbedBuilder()
      .setTitle(`⭐ ${target.username}'s Level`)
      .setColor(0xFFD700)
      .setThumbnail(target.displayAvatarURL())
      .addFields(
        { name: 'Level', value: `**${data.level}**`, inline: true },
        { name: 'XP', value: `**${data.xp}** / ${nextLevelXp}`, inline: true }
      );
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'leaderboard') {
    const sorted = [...xpData.entries()].sort((a, b) => b[1].xp - a[1].xp).slice(0, 10);
    if (sorted.length === 0) return message.reply('❌ No XP data yet. Start chatting!');
    const lines = await Promise.all(sorted.map(async ([id, d], i) => {
      const user = await client.users.fetch(id).catch(() => null);
      return `**${i + 1}.** ${user ? user.username : 'Unknown'} — Level ${d.level} (${d.xp} XP)`;
    }));
    const embed = new EmbedBuilder()
      .setTitle('🏆 XP Leaderboard')
      .setDescription(lines.join('\n'))
      .setColor(0xFFD700);
    message.channel.send({ embeds: [embed] });
  }

  else if (command === 'setxp') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.Administrator))
      return message.reply('❌ You need **Administrator** permission.');
    const target = message.mentions.users.first();
    const amount = parseInt(args[1]);
    if (!target || isNaN(amount)) return message.reply('❌ Usage: `!setxp @user <amount>`');
    const level = Math.floor(amount / 100);
    xpData.set(target.id, { xp: amount, level });
    message.reply(`✅ Set **${target.username}**'s XP to **${amount}** (Level ${level}).`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // WELCOME / GOODBYE
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'setwelcome') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const ch = message.mentions.channels.first();
    const msg = args.slice(1).join(' ');
    if (!ch || !msg) return message.reply('❌ Usage: `!setwelcome #channel <message>`\nUse `{user}` for mention and `{server}` for server name.');
    welcomeConfig.set(message.guild.id, { channelId: ch.id, message: msg });
    message.reply(`✅ Welcome message set in ${ch}!\nMessage: **${msg}**`);
  }

  else if (command === 'setgoodbye') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const ch = message.mentions.channels.first();
    const msg = args.slice(1).join(' ');
    if (!ch || !msg) return message.reply('❌ Usage: `!setgoodbye #channel <message>`\nUse `{user}` for username and `{server}` for server name.');
    goodbyeConfig.set(message.guild.id, { channelId: ch.id, message: msg });
    message.reply(`✅ Goodbye message set in ${ch}!`);
  }

  else if (command === 'testwelcome') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const config = welcomeConfig.get(message.guild.id);
    if (!config) return message.reply('❌ No welcome message set. Use `!setwelcome #channel <message>` first.');
    const ch = message.guild.channels.cache.get(config.channelId);
    if (!ch) return message.reply('❌ Welcome channel not found.');
    const text = config.message.replace('{user}', `<@${message.author.id}>`).replace('{server}', message.guild.name);
    ch.send(text);
    message.reply('✅ Test welcome message sent!');
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // AUTO-ROLE
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'autorole') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageRoles))
      return message.reply('❌ You need **Manage Roles** permission.');
    if (args[0] === 'remove') {
      autoRoles.delete(message.guild.id);
      return message.reply('✅ Auto-role removed.');
    }
    const role = message.mentions.roles.first() || message.guild.roles.cache.find(r => r.name === args[0]);
    if (!role) return message.reply('❌ Usage: `!autorole @role` or `!autorole remove`');
    autoRoles.set(message.guild.id, role.id);
    message.reply(`✅ Auto-role set to **${role.name}**. New members will automatically get this role.`);
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // SUGGESTION SYSTEM
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'suggest') {
    const text = args.join(' ');
    if (!text) return message.reply('❌ Usage: `!suggest <your suggestion>`');
    const suggestChannel = message.guild.channels.cache.find(
      c => c.type === ChannelType.GuildText && (c.name === 'suggestions' || c.name === 'suggest')
    );
    if (!suggestChannel) return message.reply('❌ No **#suggestions** channel found. Create one first.');
    const embed = new EmbedBuilder()
      .setTitle('💡 New Suggestion')
      .setDescription(text)
      .setColor(0x5865F2)
      .setAuthor({ name: message.author.tag, iconURL: message.author.displayAvatarURL() })
      .addFields({ name: 'Status', value: '⏳ Pending' })
      .setTimestamp();
    const sugMsg = await suggestChannel.send({ embeds: [embed] });
    await sugMsg.react('✅');
    await sugMsg.react('❌');
    suggestions.set(sugMsg.id, { userId: message.author.id, text, channelId: suggestChannel.id });
    message.reply(`✅ Suggestion submitted in ${suggestChannel}!`);
  }

  else if (command === 'accept' || command === 'deny') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const msgId = args[0];
    const reason = args.slice(1).join(' ') || 'No reason given';
    if (!msgId) return message.reply(`❌ Usage: \`!${command} <messageID> [reason]\``);
    const suggestion = suggestions.get(msgId);
    if (!suggestion) return message.reply('❌ Suggestion not found.');
    const ch = message.guild.channels.cache.get(suggestion.channelId);
    if (!ch) return message.reply('❌ Suggestion channel not found.');
    try {
      const sugMsg = await ch.messages.fetch(msgId);
      const status = command === 'accept' ? '✅ Accepted' : '❌ Denied';
      const color = command === 'accept' ? 0x57F287 : 0xED4245;
      const embed = new EmbedBuilder()
        .setTitle('💡 Suggestion')
        .setDescription(suggestion.text)
        .setColor(color)
        .addFields(
          { name: 'Status', value: status, inline: true },
          { name: 'Reason', value: reason, inline: true }
        )
        .setTimestamp();
      await sugMsg.edit({ embeds: [embed] });
      message.reply(`✅ Suggestion ${command === 'accept' ? 'accepted' : 'denied'}!`);
    } catch {
      message.reply('❌ Could not find the suggestion message.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // MESSAGE LOGGING
  // ══════════════════════════════════════════════════════════════════════════════

  else if (command === 'messagelog') {
    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageGuild))
      return message.reply('❌ You need **Manage Server** permission.');
    const ch = message.mentions.channels.first();
    if (!ch) return message.reply('❌ Usage: `!messagelog #channel`\nDeleted/edited messages will be logged there.');
    message.guild._messageLogChannelId = ch.id;
    message.reply(`✅ Message logs will now be sent to ${ch}.`);
  }

});

// ─── XP GAIN ON EVERY MESSAGE ─────────────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  const data = xpData.get(message.author.id) || { xp: 0, level: 0 };
  const gained = Math.floor(Math.random() * 10) + 5;
  data.xp += gained;
  const nextLevelXp = (data.level + 1) * 100;
  if (data.xp >= nextLevelXp) {
    data.level++;
    data.xp = 0;
    const levelUpCh = message.guild.channels.cache.find(
      c => c.type === ChannelType.GuildText && (c.name === 'level-up' || c.name === 'leveling' || c.name === 'general')
    );
    if (levelUpCh) {
      levelUpCh.send(`🎉 <@${message.author.id}> leveled up to **Level ${data.level}**!`).catch(() => {});
    }
  }
  xpData.set(message.author.id, data);
});

// ─── MESSAGE DELETE/EDIT LOGGING ──────────────────────────────────────────────
client.on(Events.MessageDelete, async (message) => {
  if (!message.guild || message.author?.bot) return;
  const logChId = message.guild._messageLogChannelId;
  if (!logChId) return;
  const logCh = message.guild.channels.cache.get(logChId);
  if (!logCh) return;
  const embed = new EmbedBuilder()
    .setTitle('🗑️ Message Deleted')
    .setColor(0xED4245)
    .addFields(
      { name: 'Author', value: message.author ? `<@${message.author.id}> (${message.author.tag})` : 'Unknown', inline: true },
      { name: 'Channel', value: `<#${message.channel.id}>`, inline: true },
      { name: 'Content', value: message.content || '*No text content*' }
    )
    .setTimestamp();
  logCh.send({ embeds: [embed] }).catch(() => {});
});

client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
  if (!newMessage.guild || newMessage.author?.bot) return;
  if (oldMessage.content === newMessage.content) return;
  const logChId = newMessage.guild._messageLogChannelId;
  if (!logChId) return;
  const logCh = newMessage.guild.channels.cache.get(logChId);
  if (!logCh) return;
  const embed = new EmbedBuilder()
    .setTitle('✏️ Message Edited')
    .setColor(0xFEE75C)
    .addFields(
      { name: 'Author', value: `<@${newMessage.author.id}> (${newMessage.author.tag})`, inline: true },
      { name: 'Channel', value: `<#${newMessage.channel.id}>`, inline: true },
      { name: 'Before', value: oldMessage.content?.slice(0, 1024) || '*Unknown*' },
      { name: 'After', value: newMessage.content?.slice(0, 1024) || '*Unknown*' }
    )
    .setTimestamp();
  logCh.send({ embeds: [embed] }).catch(() => {});
});

// ─── MEMBER LEAVE (GOODBYE) ───────────────────────────────────────────────────
client.on(Events.GuildMemberRemove, async (member) => {
  const config = goodbyeConfig.get(member.guild.id);
  if (!config) return;
  const ch = member.guild.channels.cache.get(config.channelId);
  if (!ch) return;
  const text = config.message
    .replace('{user}', member.user.username)
    .replace('{server}', member.guild.name);
  ch.send(text).catch(() => {});
});

// ─── BUTTON INTERACTIONS ──────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isButton()) return;

  if (interaction.customId === 'close_ticket') {
    await interaction.deferReply({ flags: 64 });
    const ticket = tickets.get(interaction.channel.id);
    if (!ticket) return interaction.editReply({ content: '❌ This is not a ticket channel.' });
    if (ticket.userId !== interaction.user.id && !interaction.member.permissions.has(PermissionsBitField.Flags.ManageChannels))
      return interaction.editReply({ content: '❌ Only the ticket creator or staff can close this.' });
    tickets.delete(interaction.channel.id);
    await interaction.editReply({ content: '🔒 Closing ticket in 5 seconds...' });
    setTimeout(() => interaction.channel.delete().catch(() => {}), 5000);
  }

  else if (interaction.customId === 'verify_button') {
    // Acknowledge the interaction immediately so Discord never shows "Interaction failed"
    await interaction.deferReply({ flags: 64 });

    try {
      const guild = interaction.guild;

      // Find or create the Verified role
      let role = guild.roles.cache.find(r => r.name === 'Verified');
      if (!role) {
        role = await guild.roles.create({
          name: 'Verified',
          color: 0x57F287,
          reason: 'Auto-created by verify system'
        });
      }

      // Check if already verified
      if (interaction.member.roles.cache.has(role.id)) {
        return interaction.editReply({ content: '✅ You are already verified!' });
      }

      // Add the role
      await interaction.member.roles.add(role);

      await interaction.editReply({ content: '✅ You are now verified! Welcome to the server.' });

      // Send DM (silently skip if DMs are closed)
      const embed = new EmbedBuilder()
        .setTitle(`✅ You've been verified in ${guild.name}!`)
        .setDescription(`Welcome, **${interaction.user.username}**! You now have full access to all channels. Enjoy your stay!`)
        .setColor(0x57F287)
        .setThumbnail(guild.iconURL())
        .setTimestamp();

      await interaction.user.send({ embeds: [embed] }).catch(() => {});

    } catch (err) {
      console.error('Verify button error:', err);
      const msg = err.code === 50013
        ? '❌ Bot lacks permission to give you the Verified role. Ask an admin to move the bot role higher.'
        : `❌ Something went wrong: ${err.message}`;
      await interaction.editReply({ content: msg });
    }
  }
});

client.login(token);
