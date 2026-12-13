// KEYS: payload, known set, reverse set, prior forward sets, new forward sets.
// ARGV: member, encoded value, TTL in ms (0 means persist), replace flag,
// prior count, prior tag strings, new tag strings.
export const WRITE_VALUE_AND_TAGS = `
local key, payload, ttl = ARGV[1], ARGV[2], ARGV[3]
local replace, count = ARGV[4] == '1', tonumber(ARGV[5])
local check = redis.acl_check_cmd
if not check then return redis.error_reply('RedisTagIndex.atomicValueWrites requires Redis 7 or later.') end
local function requireSet(i)
  local kind = redis.call('TYPE', KEYS[i]).ok
  return kind == 'none' or kind == 'set'
end
local command = {'SET', KEYS[1], payload}
if ttl ~= '0' then
  command[4], command[5] = 'PX', ttl
end
if not check(unpack(command)) or not check('SADD', KEYS[2], key) then
  return redis.error_reply('NOPERM RedisTagIndex atomic writes require SET and SADD permissions.')
end
if not requireSet(2) then return redis.error_reply('WRONGTYPE RedisTagIndex known keys must be a set.') end
local firstNew, last = 6 + count, #ARGV
local retained = {}
if replace then
  if not check('DEL', KEYS[3]) then
    return redis.error_reply('NOPERM RedisTagIndex atomic writes require DEL on reverse tag sets.')
  end
  -- Confirm the optimistic snapshot; another cache can modify tags even if
  -- we serialize writes to this key within the current CacheStack.
  local current = redis.call('SMEMBERS', KEYS[3])
  if #current ~= count then return 0 end
  local expected = {}
  for i = 6, firstNew - 1 do expected[ARGV[i]] = true end
  for _, tag in ipairs(current) do
    if not expected[tag] then return 0 end
  end
  for i = 6, last do
    if not requireSet(i - 2) then return redis.error_reply('WRONGTYPE RedisTagIndex forward tags must be sets.') end
  end
  for i = firstNew, last do
    if not check('SADD', KEYS[i - 2], key) or not check('SADD', KEYS[3], ARGV[i]) then
      return redis.error_reply('NOPERM RedisTagIndex atomic writes require SADD on tag sets.')
    end
    retained[ARGV[i]] = true
  end
  for i = 6, firstNew - 1 do
    if not retained[ARGV[i]] and not check('SREM', KEYS[i - 2], key) then
      return redis.error_reply('NOPERM RedisTagIndex atomic writes require SREM on old forward tag sets.')
    end
  end
end

-- Redis scripts do not roll back after an error. Preflight types and ACLs
-- above, and add the new forward memberships before storing the value. Keep
-- old memberships until SET succeeds so a failed SET cannot remove them.
redis.call('SADD', KEYS[2], key)
if replace then
  for i = firstNew, last do redis.call('SADD', KEYS[i - 2], key) end
end
redis.call(unpack(command))
if replace then
  redis.call('DEL', KEYS[3])
  for i = firstNew, last do redis.call('SADD', KEYS[3], ARGV[i]) end
  for i = 6, firstNew - 1 do
    if not retained[ARGV[i]] then redis.call('SREM', KEYS[i - 2], key) end
  end
end
return 1
`
