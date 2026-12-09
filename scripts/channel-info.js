/**
 * Read or set Telegram channel descriptions ("about" text, max 255 chars).
 *   node scripts/channel-info.js          print the current title + description of each channel
 *   node scripts/channel-info.js apply    set the descriptions from content/channel-descriptions.json
 * Only channels listed in that file with "approved_in" are changed.
 */
import { readFileSync } from 'node:fs';

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error('TELEGRAM_BOT_TOKEN missing');
const api = async (method, body) => {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return res.json();
};

const file = JSON.parse(readFileSync(new URL('../content/channel-descriptions.json', import.meta.url), 'utf8'));
const chats = {
  dilshod_english: process.env.TELEGRAM_CHANNEL_ID || '@dilshod_english',
  dilshod_multilevel: process.env.MULTILEVEL_CHANNEL_ID || '@dilshod_multilevel',
  blocknote: '@blocknote',
};

if (process.argv[2] === 'apply') {
  for (const [name, entry] of Object.entries(file)) {
    if (!entry.approved_in) { console.log(`skip ${name}: not approved`); continue; }
    if ([...entry.description].length > 255) throw new Error(`${name}: description over 255 chars`);
    const r = await api('setChatDescription', { chat_id: chats[name], description: entry.description });
    console.log(name, JSON.stringify(r));
  }
} else {
  for (const [name, chat] of Object.entries(chats)) {
    const r = await api('getChat', { chat_id: chat });
    const me = r.ok ? await api('getChatMember', { chat_id: r.result.id, user_id: Number(token.split(':')[0]) }) : null;
    console.log(`=== ${name} (${chat})`);
    console.log(JSON.stringify({ ok: r.ok, error: r.description, title: r.result?.title, username: r.result?.username,
      bot_status: me?.result?.status, can_change_info: me?.result?.can_change_info, description: r.result?.description }, null, 1));
  }
}
