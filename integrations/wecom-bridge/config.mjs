import path from 'node:path';

export const DEFAULT_BOT_NAME = 'AI Patrick';

function number(value, fallback, min, max, name) {
  const result = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(result) || result < min || result > max) throw new Error(`${name} must be ${min}–${max}.`);
  return result;
}
export function bridgeConfig(env, cwd) {
  if (!['true', 'false', undefined, ''].includes(env.WECOM_ENABLED)) throw new Error('WECOM_ENABLED must be true or false.');
  const enabled = env.WECOM_ENABLED === 'true';
  if (!enabled) return { enabled: false };
  let bots;
  try { bots = env.WECOM_BOTS ? JSON.parse(env.WECOM_BOTS) : [{ botId: env.WECOM_BOT_ID, secret: env.WECOM_BOT_SECRET, name: env.WECOM_BOT_NAME }]; }
  catch { throw new Error('WECOM_BOTS 不是有效 JSON，请检查格式。'); }
  if (!Array.isArray(bots) || !bots.length || bots.length > 20 || bots.some(bot => !bot || typeof bot.botId !== 'string' || !bot.botId.trim() || typeof bot.secret !== 'string' || !bot.secret.trim()) || new Set(bots.map(bot => bot.botId)).size !== bots.length) throw new Error('请配置唯一的 WECOM_BOT_ID / WECOM_BOT_SECRET，或 WECOM_BOTS JSON 数组。');
  if (bots.some(bot => bot.name !== undefined && (typeof bot.name !== 'string' || !bot.name.trim() || bot.name.length > 80 || /[@\p{Cc}\p{Cf}]/u.test(bot.name)))) throw new Error('WECOM_BOT_NAME / name 必须是最多 80 字符、不含 @ 或控制字符的机器人显示名。');
  bots = bots.map(bot => ({ ...bot, name: bot.name?.trim() ?? DEFAULT_BOT_NAME }));
  const notifyUserId = env.WECOM_NOTIFY_USER_ID?.trim() || '';
  for (const value of [notifyUserId, ...bots.map(bot => bot.notifyUserId ?? '')]) if (typeof value !== 'string' || value.length > 256 || /[\s\u0000-\u001f\u007f]/.test(value)) throw new Error('WECOM_NOTIFY_USER_ID / notifyUserId 必须是有效的企微用户标识。');
  const groupChatId = env.WECOM_SYNC_GROUP_CHAT_ID?.trim() || '';
  const groupBotId = env.WECOM_SYNC_GROUP_BOT_ID?.trim() || bots[0].botId;
  if (groupChatId && (groupChatId.length > 256 || /[\s\u0000-\u001f\u007f]/.test(groupChatId) || !bots.some(bot => bot.botId === groupBotId))) throw new Error('WECOM_SYNC_GROUP_CHAT_ID 必须是有效的群 Chat ID，WECOM_SYNC_GROUP_BOT_ID 必须是已配置的机器人。');
  const syncGroup = groupChatId ? { botId: groupBotId, recipient: groupChatId } : undefined;
  const dataDir = path.resolve(cwd, env.AGENT_DATA_DIR || '.data');
  const faeToken = env.FAE_WECOM_DM_API_TOKEN?.trim();
  const faeUrl = env.FAE_WECOM_DM_URL?.trim();
  return { enabled, bots, notifyUserId, syncGroup,
    ...(faeToken || faeUrl ? { faeNotifications: { url: faeUrl, token: faeToken, botId: env.FAE_WECOM_DM_BOT_ID?.trim() || bots[0].botId } } : {}),
    ...(env.APK_NOTIFY_ENABLED === 'true' ? {apkNotifications: {url: env.APK_NOTIFY_URL || 'http://127.0.0.1:8767', token: env.APK_NOTIFY_API_TOKEN}} : {}),
    balanceNotifications: Boolean(notifyUserId), dataDir, directory: path.join(dataDir, 'wecom'), apiUrl: env.WECOM_AGENT_URL || `http://127.0.0.1:${env.WEB_PORT || 4321}`, token: env.WECOM_API_TOKEN,
    concurrency: number(env.WECOM_MAX_CONCURRENT_RUNS, 2, 1, 8, 'WECOM_MAX_CONCURRENT_RUNS'),
    queueLimit: number(env.WECOM_QUEUE_LIMIT, 8, 1, 100, 'WECOM_QUEUE_LIMIT'),
    maxFileBytes: Math.min(number(env.FILE_MAX_BYTES, 30 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER, 'FILE_MAX_BYTES'), 30 * 1024 * 1024),
    timeoutMs: number(env.WECOM_RUN_TIMEOUT_MS, 15 * 60000, 10000, 60 * 60000, 'WECOM_RUN_TIMEOUT_MS') };
}
