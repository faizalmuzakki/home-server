import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { logCommandError } from '../utils/errorLogger.js';
import { executeCommand } from '../utils/shellExecutor.js';
import { isCommandAllowed } from '../utils/validation.js';

// Unicode block characters for visual bar
function makeBar(pct, width = 12) {
    const filled = Math.round(Math.max(0, Math.min(100, pct)) / 100 * width);
    return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function barColor(pct) {
    if (pct >= 90) return 0xED4245; // red
    if (pct >= 75) return 0xFEE75C; // yellow
    return 0x57F287;                 // green
}

/**
 * Parse `df -h` output into structured rows.
 * Handles both BusyBox (Alpine) and GNU coreutils formats.
 */
function parseDf(raw) {
    const lines = raw.trim().split('\n');
    const rows = [];

    for (let i = 1; i < lines.length; i++) {
        // Normalize whitespace
        const parts = lines[i].trim().split(/\s+/);

        // Skip line continuations (filesystem wraps to next line with only 5 fields)
        if (parts.length < 5) continue;

        // df -h columns: Filesystem Size Used Avail Use% Mounted
        // BusyBox: Filesystem  1K-blocks  Used  Available  Use%  Mounted
        const pctStr = parts[parts.length - 2];
        const mount = parts[parts.length - 1];
        const pct = parseInt(pctStr, 10);

        if (isNaN(pct)) continue;

        // Skip irrelevant pseudo-filesystems
        if (['tmpfs', 'devtmpfs', 'shm', 'overlay', 'proc', 'sysfs', 'cgroup', 'nsfs'].includes(parts[0])) {
            // Only keep overlay if it's the main fs at /
            if (parts[0] !== 'overlay' || mount !== '/') continue;
        }

        const size = parts[parts.length - 4];
        const used = parts[parts.length - 3];
        const avail = parts[parts.length - 2 - 1]; // Avail comes before Use%

        rows.push({ fs: parts[0], size, used, avail, pct, mount });
    }

    return rows;
}

export default {
    data: new SlashCommandBuilder()
        .setName('storage')
        .setDescription('Check server disk usage (admin only)')
        .addSubcommand(sub =>
            sub.setName('all')
                .setDescription('Show disk usage with a warning at 90% (default view)')
        )
        .addSubcommand(sub =>
            sub.setName('disk')
                .setDescription('Show raw disk usage for all filesystems (df -h)')
        ),

    async execute(interaction) {
        const validation = isCommandAllowed(interaction, 'ALLOWED_DEPLOY_USERS', null);
        if (!validation.allowed) {
            return interaction.reply({ content: validation.reason, flags: MessageFlags.Ephemeral });
        }

        const sub = interaction.options.getSubcommand();
        await interaction.deferReply();

        try {
            if (sub === 'disk') {
                await handleDisk(interaction);
            } else {
                await handleAll(interaction);
            }
        } catch (error) {
            await logCommandError(interaction, error, 'storage');
            await interaction.editReply({ content: 'Failed to retrieve storage info.' });
        }
    },
};

async function handleDisk(interaction) {
    const { stdout, exitCode } = await executeCommand('df -h', { cwd: '/', timeout: 10_000 });

    if (exitCode !== 0 || !stdout.trim()) {
        return interaction.editReply({ content: '❌ Failed to run `df -h`.' });
    }

    const rows = parseDf(stdout);

    if (!rows.length) {
        return interaction.editReply({
            content: `No filesystems found. Raw output:\n\`\`\`\n${stdout.slice(0, 1800)}\n\`\`\``,
        });
    }

    const worstPct = Math.max(...rows.map(r => r.pct));
    const fields = rows.map(r => ({
        name: `\`${r.mount}\`  ${r.fs}`,
        value: `\`[${makeBar(r.pct)}] ${r.pct}%\`  ${r.used} used / ${r.size}  ·  ${r.avail} free`,
        inline: false,
    }));

    await interaction.editReply({
        embeds: [{
            color: barColor(worstPct),
            title: '💾 Disk Usage',
            fields,
            footer: { text: 'df -h inside bot container' },
            timestamp: new Date().toISOString(),
        }],
    });
}

async function handleAll(interaction) {
    const { stdout } = await executeCommand('df -h', { cwd: '/', timeout: 10_000 });
    const dfRows = parseDf(stdout);
    const worstPct = dfRows.length ? Math.max(...dfRows.map(r => r.pct)) : 0;
    const fields = [];

    // Disk usage section
    if (dfRows.length) {
        fields.push(...dfRows.map(r => ({
            name: `\`${r.mount}\`  ${r.fs}`,
            value: `\`[${makeBar(r.pct)}] ${r.pct}%\`  ${r.used} / ${r.size}  ·  ${r.avail} free`,
            inline: false,
        })));
    } else {
        fields.push({ name: '⚠️ Disk Info', value: 'Could not parse df output', inline: false });
    }

    // Alert if any filesystem is ≥ 90%
    const critical = dfRows.filter(r => r.pct >= 90);
    let description;
    if (critical.length) {
        description = `⚠️ **Critical:** ${critical.map(r => `\`${r.mount}\` at **${r.pct}%**`).join(', ')}`;
    }

    await interaction.editReply({
        embeds: [{
            color: barColor(worstPct),
            title: '💾 Storage Overview',
            description,
            fields,
            footer: { text: 'df -h inside bot container' },
            timestamp: new Date().toISOString(),
        }],
    });
}
