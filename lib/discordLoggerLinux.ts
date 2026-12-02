import dotenv from 'dotenv';
import { isLocalMode } from './localMode.js';
dotenv.config({ quiet: true });

type DiscordLogLevel = 'ERROR' | 'WARN' | 'OK' | 'NOTICE';
type IssueLevel = Exclude<DiscordLogLevel, 'OK' | 'NOTICE'>;
type LoggedIssue = {
    level: IssueLevel;
    context: string;
};

const levelColors: Record<DiscordLogLevel, number> = {
    ERROR: 0xed4245,
    WARN: 0xfee75c,
    OK: 0x57f287,
    NOTICE: 0x5865f2,
};

function truncate(value: string, maxLength: number) {
    if (value.length <= maxLength) {
        return value;
    }

    return `${value.slice(0, maxLength - 3)}...`;
}

function oneLine(value: string) {
    return value.replace(/\s+/g, ' ').trim();
}

function getMentionRoleId() {
    const roleId = process.env.DISCORD_MENTION_ROLE_ID?.trim();
    return roleId || undefined;
}

export class DiscordLogger {
    private errorCount = 0;
    private warningCount = 0;
    private issues: LoggedIssue[] = [];
    private missingWebhookWarned = false;
    private readonly scriptName: string;

    constructor(scriptName: string) {
        this.scriptName = scriptName;
    }

    get hasIssues() {
        return this.issues.length > 0;
    }

    get hasErrors() {
        return this.errorCount > 0;
    }

    get hasWarnings() {
        return this.warningCount > 0;
    }

    error(context: string) {
        this.errorCount += 1;
        this.recordIssue('ERROR', context);
    }

    warn(context: string) {
        this.warningCount += 1;
        this.recordIssue('WARN', context);
    }

    async finish() {
        // Managed runs publish warnings/failures through the state-change monitor.
        if (process.env.DISCORD_ISSUES_VIA_MONITOR === 'true') return;
        if (this.hasIssues) {
            const level = this.errorCount > 0 ? 'ERROR' : 'WARN';

            await this.queueMessage(
                level,
                this.formatIssueSummary(),
            );
            return;
        }

        // Successful runs are quiet; rotationUpdate reports actual changes.
    }

    async rotationUpdate(context: string) {
        await this.sendMessage('OK', context, { long: true });
    }

    // Sends a staff notice immediately, mentioning the configured staff role.
    // Unlike warn/error it bypasses the monitor relay, so callers can rely on
    // the return value to decide whether the notice was actually delivered.
    async staffNotice(context: string): Promise<boolean> {
        try {
            return await this.sendMessage('NOTICE', context, { mentionStaff: true });
        } catch (error) {
            console.warn('Failed to send Discord staff notice:', error);
            return false;
        }
    }

    private recordIssue(level: IssueLevel, context: string) {
        this.issues.push({ level, context: oneLine(context) });
    }

    private formatIssueSummary() {
        const overview = `Overview: ${this.errorCount} error${
            this.errorCount === 1 ? '' : 's'
        }, ${this.warningCount} warning${
            this.warningCount === 1 ? '' : 's'
        }.`;
        const footer = '\nCheck stored logs for details.';
        const codeBlockOverhead = '\n```\n\n```'.length;
        const maxCodeLength = 2048 - overview.length - footer.length - codeBlockOverhead;
        const issueLines = this.issues
            .map(
                (issue, index) =>
                    `${index + 1}. [${issue.level}] ${truncate(
                        issue.context,
                        140,
                    )}`,
            )
            .join('\n');

        return `${overview}\n\`\`\`\n${truncate(
            issueLines,
            maxCodeLength,
        )}\n\`\`\`${footer}`;
    }

    private async queueMessage(
        level: DiscordLogLevel,
        context: string,
    ) {
        await this.sendMessage(level, context).catch((error: unknown) => {
            console.warn('Failed to send Discord webhook message:', error);
        });
    }

    private async sendMessage(
        level: DiscordLogLevel,
        context: string,
        options: { long?: boolean; mentionStaff?: boolean } = {},
    ): Promise<boolean> {
        if (isLocalMode()) return false;
        const webhookUrl = process.env.DISCORD_WEBHOOK_URL;

        if (!webhookUrl) {
            if (!this.missingWebhookWarned) {
                console.warn(
                    'DISCORD_WEBHOOK_URL is not set; skipping Discord webhook messages.',
                );
                this.missingWebhookWarned = true;
            }
            return false;
        }

        // Errors and staff notices ping the configured staff role.
        const roleId = getMentionRoleId();
        const mentionRoleId =
            roleId && (level === 'ERROR' || options.mentionStaff) ? roleId : undefined;
        const content = mentionRoleId ? `<@&${mentionRoleId}>` : undefined;

        const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                content,
                allowed_mentions: mentionRoleId
                    ? {
                          parse: [],
                          roles: [mentionRoleId],
                      }
                    : { parse: [] },
                embeds: [
                    {
                        title: `${level}: ${this.scriptName}`,
                        description: truncate(context, options.long ? 4096 : 2048),
                        color: levelColors[level],
                        timestamp: new Date().toISOString(),
                    },
                ],
            }),
        });

        if (!response.ok) {
            const responseText = await response.text();
            throw new Error(
                `Discord webhook failed with HTTP ${response.status}: ${responseText}`,
            );
        }
        return true;
    }
}
