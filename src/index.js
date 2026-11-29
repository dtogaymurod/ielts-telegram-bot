/**
 * IELTS Telegram Bot — Main Entry Point (1 Post Per Day System)
 * 
 * Automatically posts concise, high-value IELTS preparation content to Telegram.
 * Rotates daily through 4 skills: Listening ➡️ Reading ➡️ Writing ➡️ Speaking.
 * Enforces single-screen length (no scroll) and 100% completion validation.
 * 
 * Usage:
 *   node src/index.js              — Normal mode (sends to channel)
 *   node src/index.js --dry-run    — Preview mode (prints to console)
 *   node src/index.js --test       — Test mode (generates + prints, no send)
 * 
 * Environment Variables:
 *   TELEGRAM_BOT_TOKEN    — Bot token from @BotFather
 *   TELEGRAM_CHANNEL_ID   — Channel username (@channel) or ID (-100xxx)
 *   GEMINI_API_KEY        — Google Gemini API key
 *   SKILL                 — Force specific skill ('listening', 'reading', 'writing', 'speaking')
 *   TELEGRAM_ADMIN_ID     — Turns on review: only the post the admin approved
 *                           the evening before is published (see src/review.js)
 */

import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { sendMessage, sendLocalPhoto, validateConfig } from './telegram.js';
import { renderPoster, renderLoneWolfPoster, renderHackPoster } from './poster.js';
import {
  getTimeSlot, getNextSkill, getRotationState, getSkillHackFallback, isLoneWolfDay, getNextLoneWolfPost,
  peekLoneWolfPost, markLoneWolfPublished, peekDailyPost, markDailyPostUsed, getDailyPost,
} from './content-selector.js';
import { generateDailySkillPost } from './gemini.js';
import { approvedDraft, dateAt, markPublished, openReview, reviewEnabled } from './review.js';

// Parse CLI flags
const args = process.argv.slice(2);
const isDryRun = args.includes('--dry-run');
const isTest = args.includes('--test');
const SLOT = '19:30';

/** content/slots.json "daily_1930": false turns the 19:30 bot post off (preview and publish). */
export function dailySlotOn() {
  const file = new URL('../content/slots.json', import.meta.url);
  if (!existsSync(file)) return true;
  try {
    return JSON.parse(readFileSync(file, 'utf-8')).daily_1930 !== false;
  } catch {
    return true;
  }
}

/**
 * Send a Lone Wolf task: poster (steps) + caption (the rest) when the task
 * has a "poster" block, otherwise the old text post.
 */
async function sendLoneWolf(post) {
  if (post.poster && post.caption) {
    const posterPath = renderLoneWolfPoster(post);
    if (posterPath) {
      try {
        const result = await sendLocalPhoto(posterPath, post.caption);
        console.log(`✅ Lone Wolf poster sent! Message ID: ${result.message_id}`);
        return;
      } catch (error) {
        console.error('⚠️ Lone Wolf poster send failed, falling back to text post:', error.message);
      }
    }
  }
  const result = await sendMessage(post.post_text.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>'), { disablePreview: true });
  console.log(`✅ Lone Wolf text sent! Message ID: ${result.message_id}`);
}

/**
 * The day's skill post: the next ready-made post from content/daily-posts.json
 * ({ hack, bankIndex }); Gemini text (then the old fallback list) only when
 * that skill's bank has run out ({ text, bankIndex: null }).
 */
async function writeSkillPost(skill) {
  const ready = peekDailyPost(skill);
  if (ready) {
    console.log(`📚 Ready-made ${skill} post #${ready.index + 1} (${ready.remaining - 1} left after this one)`);
    return { hack: ready.post, bankIndex: ready.index };
  }
  console.log(`⚠️ No ready-made ${skill} posts left, asking Gemini...`);
  const text = await writeGeminiPost(skill);
  return text ? { text, bankIndex: null } : null;
}

/** Write the day's skill post with Gemini (pre-screened fallback if AI fails), as safe Telegram HTML. */
async function writeGeminiPost(skill) {
  console.log(`🤖 Generating compact single-screen post for ${skill}...`);
  let postText = await generateDailySkillPost(skill);

  if (!postText) {
    console.log('⚠️ AI generation failed or offline. Using pre-screened fallback from database...');
    postText = getSkillHackFallback(skill);
  }
  if (!postText) return null;

  // Safety sanitization of markdown bold/italic residues to valid Telegram HTML
  postText = postText.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');
  postText = postText.replace(/<br\s*\/?>/gi, '\n');
  postText = postText.replace(/&(?!(amp|lt|gt|quot|apos);)/g, '&amp;');
  postText = postText.replace(/<(?!b>|\/b>|i>|\/i>|u>|\/u>|a |\/a>)/g, '&lt;');
  return postText;
}

const SKILL_ICONS = { LISTENING: '🎧', READING: '📖', WRITING: '✍️', SPEAKING: '🗣️' };
const SKILL_NAMES = { LISTENING: 'Listening', READING: 'Reading', WRITING: 'Writing', SPEAKING: 'Speaking' };
const CALLS = [
  '💬 Have you made this mistake too? Write in the comments 👇',
  '💬 Did you know this tip? Leave ✅ or ❌ in the comments 👇',
  '💬 Got a question? Write it in the comments and I will answer 👇',
  '👥 Tag a friend who needs this tip!',
];

/**
 * The poster already shows the whole post, so the caption only points to it
 * and adds a call to action instead of repeating the text.
 */
export function buildSkillCaption(postText) {
  const skill = (/IELTS\s+([A-Z]+)/.exec(postText.replace(/<[^>]+>/g, '')) || [])[1] || '';
  const icon = SKILL_ICONS[skill] || '💡';
  const name = SKILL_NAMES[skill] ? `${SKILL_NAMES[skill]} ` : '';
  const day = Math.floor(Date.now() / 86_400_000);
  return [
    `${icon} <b>Today's ${name}tip is in the picture</b> 👆`,
    '',
    '🔖 Save it and look at it again before the exam.',
    CALLS[day % CALLS.length],
    '',
    '👉 Telegram: @dilshod_english',
    '📸 Instagram: instagram.com/dilshod.ustoz',
  ].join('\n');
}

const HACK_FOOTER = ['👉 Telegram: @dilshod_english', '📸 Instagram: instagram.com/dilshod.ustoz'];

/** Ready-made post: orange poster + its own caption (the caption adds to the poster, never repeats it). */
async function sendHackPost(post) {
  const caption = [post.caption, '', ...HACK_FOOTER].join('\n');
  const posterPath = renderHackPoster(post);
  if (posterPath) {
    const result = await sendLocalPhoto(posterPath, caption);
    console.log(`✅ Skill poster sent! Message ID: ${result.message_id}`);
    return;
  }
  // Poster failed: send the same content as text
  const rows = post.rows.map(([mark, text]) => `${/^[0-9A-Z]{1,2}$/.test(mark) ? `${mark}.` : mark} ${text.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')}`);
  const result = await sendMessage([`<b>${post.title}</b>`, post.subtitle, '', ...rows, '', caption].join('\n'), {});
  console.log(`✅ Skill post sent as text. Message ID: ${result.message_id}`);
}

/** Send whichever kind writeSkillPost returned. */
function sendDailyPost(post) {
  return post.hack ? sendHackPost(post.hack) : sendSkillPost(post.text);
}

/** Branded poster image (the whole post) with a short caption; the full text alone if the poster fails. */
async function sendSkillPost(postText) {
  const posterPath = renderPoster(postText);
  if (posterPath) {
    console.log('🖼 Sending poster...');
    try {
      const result = await sendLocalPhoto(posterPath, buildSkillCaption(postText));
      console.log(`✅ Poster sent! Message ID: ${result.message_id}`);
      return;
    } catch (error) {
      console.error('⚠️ Poster send failed, falling back to text post:', error.message);
    }
  }

  console.log('📤 Sending post text...');
  try {
    const result = await sendMessage(postText, {});
    console.log(`✅ Text sent! Message ID: ${result.message_id}`);
  } catch (error) {
    if (!error.message.includes("can't parse entities")) throw error;
    console.log('⚠️ Entity parsing issue detected. Retrying without HTML parse mode...');
    const plainResult = await sendMessage(postText.replace(/<[^>]+>/g, ''), { extra: { parse_mode: '' } });
    console.log(`✅ Sent as plain text. Message ID: ${plainResult.message_id}`);
  }
}

/**
 * Evening preview for review: tomorrow's 19:30 post (date is YYYY-MM-DD).
 * The Gemini text is written now, so the admin approves the exact text that
 * goes out; the skill rotation only moves on when it is published.
 */
export async function prepareDailyDraft(date) {
  if (!dailySlotOn()) return null;
  if (isLoneWolfDay(dateAt(date))) {
    const post = peekLoneWolfPost();
    if (!post) throw new Error('Yolg‘iz bo‘ri topshiriqlari tugadi, content/lone_wolf_queue.json ga yangilarini qo‘shish kerak');
    return {
      slot: SLOT,
      label: `Yolg‘iz bo‘ri #${post.index}`,
      meta: { type: 'lonewolf', index: post.index },
      send: () => sendLoneWolf(post),
    };
  }
  const skill = getRotationState().nextSkill || 'listening';
  const post = await writeSkillPost(skill);
  if (!post) throw new Error(`${skill} posti uchun matn topilmadi`);
  return {
    slot: SLOT,
    label: `Kundalik post (${skill.toUpperCase()})`,
    meta: post.hack
      ? { type: 'skill', skill, bank_index: post.bankIndex, title: post.hack.title }
      : { type: 'skill', skill, text: post.text, bank_index: null },
    send: () => sendDailyPost(post),
  };
}

/** Review on: publish the draft the admin approved last night. */
async function publishApproved() {
  const review = await openReview();
  const draft = await approvedDraft(review, SLOT);
  if (!draft) return;

  if (draft.meta.type === 'lonewolf') {
    const queue = JSON.parse(readFileSync(new URL('../content/lone_wolf_queue.json', import.meta.url), 'utf-8'));
    const post = queue.posts.find((p) => p.index === draft.meta.index);
    console.log(`🐺 Publishing approved Lone Wolf task #${post.index}: ${post.title}`);
    await sendLoneWolf(post);
    markLoneWolfPublished(post.index);
  } else {
    console.log(`🎯 Publishing approved ${draft.meta.skill} post`);
    const ready = draft.meta.bank_index != null && getDailyPost(draft.meta.skill, draft.meta.bank_index);
    if (ready) {
      await sendHackPost(ready);
      markDailyPostUsed(draft.meta.skill, draft.meta.bank_index);
    } else {
      await sendSkillPost(draft.meta.text);
    }
    getNextSkill(); // advance the rotation now that the post is out
  }
  await markPublished(review, SLOT);
}

async function main() {
  console.log('🚀 IELTS Telegram Bot starting (Daily 1-Post System)...');
  console.log(`📅 Timestamp: ${new Date().toISOString()}`);
  console.log(`⏰ Tashkent Time: ${getTimeSlot()}`);

  const preview = isDryRun || isTest;
  const forcedSkill = process.env.SKILL || process.env.CONTENT_TYPE;

  if (!forcedSkill && !dailySlotOn()) {
    console.log('ℹ️ 19:30 bot post is off (content/slots.json daily_1930: false). Nothing to do.');
    return;
  }

  // Validate bot config (skip for preview/test)
  if (!preview) {
    validateConfig();
    if (reviewEnabled() && !forcedSkill) return publishApproved();
  }

  // Check if today is a Lone Wolf scheduled day (Tuesday, Thursday, Saturday)
  if (!forcedSkill && isLoneWolfDay()) {
    const loneWolf = getNextLoneWolfPost();
    if (loneWolf?.alreadyPublishedToday) {
      console.log("ℹ️ Today's Lone Wolf task has already been published. Skipping to maintain strictly 1 post per day.");
      return;
    }
    if (loneWolf?.post) {
      console.log(`🐺 Today is Lone Wolf day (Tue/Thu/Sat)! Publishing task #${loneWolf.post.index}: ${loneWolf.post.title}...`);
      if (preview) {
        const posterPath = loneWolf.post.poster && loneWolf.post.caption ? renderLoneWolfPoster(loneWolf.post) : null;
        console.log(posterPath ? `\n🐺 Poster preview saved: ${posterPath}\n\n${loneWolf.post.caption}\n` : `\n${loneWolf.post.post_text}\n`);
        console.log('✅ Dry run complete. No message sent.');
        return;
      }
      await sendLoneWolf(loneWolf.post);
      loneWolf.advance();
      return;
    }
  }

  // Determine which skill to post today (Listening ➡️ Reading ➡️ Writing ➡️ Speaking)
  const skill = getNextSkill();
  console.log(`🎯 Today's Selected Skill: [${skill.toUpperCase()}]`);

  const post = await writeSkillPost(skill);
  if (post?.hack) {
    if (preview) {
      const path = renderHackPoster(post.hack);
      console.log(`🖼 Poster preview saved: ${path}\n\nCaption:\n${post.hack.caption}`);
      console.log('✅ Dry run complete. No message sent.');
      return;
    }
    await sendHackPost(post.hack);
    markDailyPostUsed(skill, post.bankIndex);
    return;
  }
  const postText = post?.text;
  if (!postText) {
    console.error(`❌ Could not generate or retrieve content for '${skill}'.`);
    process.exit(1);
  }

  const charCount = postText.length;
  const wordCount = postText.trim().split(/\s+/).length;
  console.log(`📏 Length: ${charCount} chars | ~${wordCount} words`);

  if (preview) {
    console.log('\n📱 ═══ SINGLE-SCREEN POST PREVIEW ═══\n');
    console.log(postText);
    console.log('\n═════════════════════════════════════\n');
    console.log(`• Scroll-free on mobile: ${charCount <= 850 ? 'YES ✅' : 'NO ⚠️'}`);
    const previewPoster = renderPoster(postText);
    if (previewPoster) console.log(`🖼 Poster preview saved: ${previewPoster}\n\nCaption:\n${buildSkillCaption(postText)}`);
    console.log('✅ Dry run complete. No message sent.');
    return;
  }

  await sendSkillPost(postText);
}

// Run when executed directly (src/review.js imports prepareDailyDraft)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('💥 Fatal error:', error.message);
    process.exit(1);
  });
}
