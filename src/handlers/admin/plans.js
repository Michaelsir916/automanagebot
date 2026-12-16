const path = require('path');
const { DATA_DIR } = require('./dataDir');
const { readJSON, writeJSON } = require('./atomicWrite');
const { genId } = require('../utils/ids');

const FILE = path.join(DATA_DIR, 'plans.json');

// A plan is either:
//   type: 'single' -> channelIds has exactly 1 channel
//   type: 'bundle'  -> channelIds has 2+ channels, all unlocked/kicked together
// Shape: { id, type, title, channelIds:[], durationDays, price, testPrice, active, createdAt, createdBy }

function loadAll() {
  return readJSON(FILE, { plans: [] });
}
function saveAll(data) {
  writeJSON(FILE, data);
}

function list() {
  return loadAll().plans;
}
function listActive() {
  return list().filter(p => p.active);
}

// Every active plan a user could buy that includes this channel - a
// channel's own single plans AND any bundle that happens to include it.
function listActiveByChannel(channelId) {
  return listActive().filter(p => p.channelIds.includes(channelId));
}
function listActiveBundles() {
  return listActive().filter(p => p.type === 'bundle');
}
function listActiveSingles() {
  return listActive().filter(p => p.type === 'single');
}

function listActiveTrials() {
  return listActive().filter(p => p.oncePerUser);
}

// The plan that sells this channel on its own (the one the admin priced
// when adding the channel, or an older single plan).
function getSingleForChannel(channelId) {
  const singles = list().filter(p => p.type === 'single' && p.channelIds[0] === channelId);
  return singles.find(p => p.auto) || singles[0] || null;
}

// Every channel is sold through a single-channel plan, so the admin only
// prices the channel once. Channels from older versions carried their own
// price/length: they get a matching plan the first time we see them.
function ensureSinglePlan(channel) {
  const existing = getSingleForChannel(channel.id);
  if (existing || !(channel.price > 0)) return existing;
  return add({
    id: genId('plan'), type: 'single', auto: true, title: channel.title, channelIds: [channel.id],
    price: channel.price, testPrice: channel.testPrice,
    ...(channel.perDay ? { perDay: true } : { durationDays: channel.durationDays }),
    active: channel.active !== false, createdAt: new Date().toISOString(), createdBy: channel.createdBy
  });
}

function removeSinglesOf(channelId) {
  const data = loadAll();
  data.plans = data.plans.filter(p => !(p.type === 'single' && p.channelIds[0] === channelId));
  saveAll(data);
}

function getById(id) {
  return list().find(p => p.id === id) || null;
}
function add(plan) {
  const data = loadAll();
  data.plans.push(plan);
  saveAll(data);
  return plan;
}
function update(id, patch) {
  const data = loadAll();
  const idx = data.plans.findIndex(p => p.id === id);
  if (idx === -1) return null;
  data.plans[idx] = { ...data.plans[idx], ...patch };
  saveAll(data);
  return data.plans[idx];
}
function remove(id) {
  const data = loadAll();
  data.plans = data.plans.filter(p => p.id !== id);
  saveAll(data);
}

module.exports = {
  list, listActive, listActiveByChannel, listActiveBundles, listActiveSingles, listActiveTrials,
  getById, getSingleForChannel, ensureSinglePlan, removeSinglesOf, add, update, remove
};
