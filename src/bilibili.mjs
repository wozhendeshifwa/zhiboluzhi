const DEFAULT_API_BASE = "https://api.live.bilibili.com";

export class BilibiliApiError extends Error {
  constructor(message) {
    super(message);
    this.name = "BilibiliApiError";
  }
}

function normalizeTargetReference(input) {
  const text = String(input || "").trim();
  if (/^\d+$/.test(text)) {
    return { roomId: text };
  }
  try {
    const url = new URL(text);
    if (
      ["live.bilibili.com", "www.live.bilibili.com"].includes(url.hostname)
    ) {
      const match = url.pathname.match(/\/(?:blanc\/)?(\d+)\/?$/);
      if (match) {
        return { roomId: match[1] };
      }
    }
    if (url.hostname === "space.bilibili.com") {
      const match = url.pathname.match(/^\/(\d+)(?:\/.*)?$/);
      if (match) {
        return { uid: match[1] };
      }
    }
  } catch {
    // Converted into the consistent validation error below.
  }
  throw new BilibiliApiError(
    "直播目标必须是数字 room id、live.bilibili.com 链接或 space.bilibili.com 主页"
  );
}

export function normalizeRoomId(input) {
  const reference = normalizeTargetReference(input);
  if (reference.roomId) {
    return reference.roomId;
  }
  throw new BilibiliApiError("直播间必须是数字 room id 或直播链接");
}

async function fetchJson(apiBase, pathname, query, env) {
  const url = new URL(pathname, apiBase);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, String(value));
  }
  let response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: "application/json",
        Referer: "https://live.bilibili.com/",
        "User-Agent": "Mozilla/5.0 BiliRecorder/0.1"
      },
      signal: AbortSignal.timeout(Number(env.BILI_REC_HTTP_TIMEOUT_MS || 10000))
    });
  } catch (error) {
    throw new BilibiliApiError(`无法连接 B 站接口：${error.message}`);
  }
  if (!response.ok) {
    throw new BilibiliApiError(`B 站接口返回 HTTP ${response.status}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new BilibiliApiError("B 站接口返回了非 JSON 内容");
  }
  if (payload.code !== 0 || !payload.data) {
    throw new BilibiliApiError(
      `B 站接口错误 ${payload.code}: ${payload.message || payload.msg || "未知错误"}`
    );
  }
  return payload.data;
}

export async function resolveRoom(input, env = process.env, options = {}) {
  const reference = normalizeTargetReference(input);
  const apiBase = env.BILI_REC_API_BASE || DEFAULT_API_BASE;
  let inputRoomId = reference.roomId;
  if (reference.uid) {
    const roomInfo = await fetchJson(
      apiBase,
      "/room/v1/Room/getRoomInfoOld",
      { mid: reference.uid },
      env
    );
    if (!roomInfo.roomid) {
      throw new BilibiliApiError("该 B 站用户没有可解析的直播间");
    }
    inputRoomId = String(roomInfo.roomid);
  }
  const roomInit = await fetchJson(
    apiBase,
    "/room/v1/Room/room_init",
    { id: inputRoomId },
    env
  );
  const canonicalRoomId = String(roomInit.room_id);
  const room = await fetchJson(
    apiBase,
    "/room/v1/Room/get_info",
    { room_id: canonicalRoomId },
    env
  );
  const uid = String(room.uid);
  let name = String(options.fallbackName || "").trim();
  if (!name) {
    const master = await fetchJson(
      apiBase,
      "/live_user/v1/Master/info",
      { uid },
      env
    );
    name = String(master.info?.uname || "").trim();
  }
  if (!name) {
    throw new BilibiliApiError("无法解析主播名称；请使用 --name 提供名称");
  }
  return {
    roomId: inputRoomId,
    canonicalRoomId,
    uid,
    name,
    url: `https://live.bilibili.com/${inputRoomId}`,
    enabled: true
  };
}

export async function getRoomStatus(target, env = process.env) {
  const apiBase = env.BILI_REC_API_BASE || DEFAULT_API_BASE;
  return fetchJson(
    apiBase,
    "/room/v1/Room/get_info",
    { room_id: target.canonicalRoomId },
    env
  );
}

export async function getRoomPlayInfo(target, env = process.env) {
  const apiBase = env.BILI_REC_API_BASE || DEFAULT_API_BASE;
  return fetchJson(
    apiBase,
    "/xlive/web-room/v2/index/getRoomPlayInfo",
    {
      room_id: target.canonicalRoomId,
      protocol: "0,1",
      format: "0,1,2",
      codec: "0,1",
      qn: "10000",
      platform: "web",
      ptype: "8",
      dolby: "5",
      panorama: "1"
    },
    env
  );
}
