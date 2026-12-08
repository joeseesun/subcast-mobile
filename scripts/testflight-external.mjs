#!/usr/bin/env node
// Submits an uploaded TestFlight build to the external "公开测试" group after Apple finishes processing.
// Usage: node scripts/testflight-external.mjs <build-number> [whats-new-zh] [whats-new-en]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const BUNDLE_ID = "ai.qiaomu.subcast.mobile";
const DEFAULT_GROUP_NAME = "公开测试";
const DEFAULT_WHATS_NEW_ZH = "常规修复与体验优化。";
const POLL_INTERVAL_MS = 15_000;
const MAX_WAIT_MS = 30 * 60_000;

const [buildArg, whatsNewZhArg = "", whatsNewEnArg = ""] = process.argv.slice(2);
if (!buildArg) {
  console.error("Usage: node scripts/testflight-external.mjs <build-number> [whats-new-zh] [whats-new-en]");
  process.exit(1);
}

function loadAscCredentials() {
  let keyId = process.env.ASC_KEY_ID || "";
  let issuerId = process.env.ASC_ISSUER_ID || "";
  if (!keyId || !issuerId) {
    const envPath = path.join(os.homedir(), ".appstoreconnect", "subcast.env");
    if (!fs.existsSync(envPath)) {
      throw new Error(`Missing App Store Connect env file at ${envPath}`);
    }
    for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eq = cleaned.indexOf("=");
      if (eq <= 0) continue;
      const k = cleaned.slice(0, eq).trim();
      let v = cleaned.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (k === "ASC_KEY_ID" && !keyId) keyId = v;
      if (k === "ASC_ISSUER_ID" && !issuerId) issuerId = v;
    }
  }
  if (!keyId || !issuerId) {
    throw new Error("ASC_KEY_ID or ASC_ISSUER_ID is not configured");
  }
  const keyPath = path.join(os.homedir(), ".appstoreconnect", "private_keys", `AuthKey_${keyId}.p8`);
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Missing App Store Connect API private key file for configured key`);
  }
  const privateKey = fs.readFileSync(keyPath, "utf8");
  return { keyId, issuerId, privateKey };
}

const creds = loadAscCredentials();
let cachedToken = "";
let cachedTokenExp = 0;

function getToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 60) {
    return cachedToken;
  }
  const b64u = (v) => Buffer.from(v).toString("base64url");
  const exp = now + 15 * 60;
  const header = b64u(JSON.stringify({ alg: "ES256", kid: creds.keyId, typ: "JWT" }));
  const payload = b64u(JSON.stringify({ iss: creds.issuerId, iat: now, exp, aud: "appstoreconnect-v1" }));
  const sig = crypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: creds.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  cachedToken = `${header}.${payload}.${sig}`;
  cachedTokenExp = exp;
  return cachedToken;
}

async function asc(method, apiPath, body, allowStatuses = []) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!res.ok && !allowStatuses.includes(res.status)) {
    throw new Error(`ASC ${method} ${apiPath} failed (${res.status}): ${text}`);
  }
  return { status: res.status, data: parsed };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findProcessedBuild(appId, buildVersion) {
  const trainVersion = process.env.TESTFLIGHT_VERSION || "";
  const trainFilter = trainVersion ? `&filter[preReleaseVersion.version]=${encodeURIComponent(trainVersion)}` : "";
  const deadline = Date.now() + MAX_WAIT_MS;
  while (true) {
    const { data } = await asc(
      "GET",
      `/v1/builds?filter[app]=${encodeURIComponent(appId)}&filter[version]=${encodeURIComponent(buildVersion)}${trainFilter}&sort=-uploadedDate&limit=1&include=buildBetaDetail,betaGroups,betaBuildLocalizations,betaAppReviewSubmission,preReleaseVersion`,
    );
    const build = data?.data?.[0];
    if (build) {
      const state = build.attributes?.processingState;
      const hasBetaDetail = Boolean(build.relationships?.buildBetaDetail?.data?.id);
      if (state === "VALID" && hasBetaDetail) return data;
      if (state && state !== "VALID" && state !== "PROCESSING") {
        throw new Error(`Build ${buildVersion} finished processing in unexpected state: ${state}`);
      }
      console.log(`Waiting for build ${buildVersion} TestFlight details (${state || "PROCESSING"})...`);
    } else {
      console.log(`Waiting for build ${buildVersion} to appear in App Store Connect...`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for build ${buildVersion} to finish processing`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function syncLocalization(buildId, existingByLocale, locale, whatsNew) {
  const existing = existingByLocale.get(locale);
  if (existing) {
    if (existing.attributes?.whatsNew === whatsNew) return;
    await asc("PATCH", `/v1/betaBuildLocalizations/${existing.id}`, {
      data: {
        type: "betaBuildLocalizations",
        id: existing.id,
        attributes: { whatsNew },
      },
    });
  } else {
    await asc("POST", "/v1/betaBuildLocalizations", {
      data: {
        type: "betaBuildLocalizations",
        attributes: { locale, whatsNew },
        relationships: { build: { data: { type: "builds", id: buildId } } },
      },
    });
  }
}

async function main() {
  const { data: apps } = await asc("GET", `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE_ID)}`);
  const appId = apps?.data?.[0]?.id;
  if (!appId) throw new Error(`App not found for bundleId ${BUNDLE_ID}`);

  const buildPayload = await findProcessedBuild(appId, buildArg);
  const build = buildPayload.data[0];
  const buildId = build.id;
  const inc = new Map((buildPayload.included || []).map((x) => [`${x.type}:${x.id}`, x]));

  const existingByLocale = new Map();
  for (const ref of build.relationships?.betaBuildLocalizations?.data || []) {
    const loc = inc.get(`betaBuildLocalizations:${ref.id}`);
    if (loc?.attributes?.locale) existingByLocale.set(loc.attributes.locale, loc);
  }

  const zhCurrent = existingByLocale.get("zh-Hans")?.attributes?.whatsNew || "";
  const targetZh = whatsNewZhArg.trim() || zhCurrent || DEFAULT_WHATS_NEW_ZH;
  await syncLocalization(buildId, existingByLocale, "zh-Hans", targetZh);
  if (whatsNewEnArg.trim()) {
    await syncLocalization(buildId, existingByLocale, "en-US", whatsNewEnArg.trim());
  }

  const { data: groupsResp } = await asc("GET", `/v1/apps/${appId}/betaGroups`);
  const allGroups = groupsResp?.data || [];
  let targetGroups = allGroups.filter((g) => !g.attributes?.isInternalGroup && g.attributes?.name === DEFAULT_GROUP_NAME);
  if (targetGroups.length === 0) {
    targetGroups = allGroups.filter((g) => !g.attributes?.isInternalGroup);
  }
  if (targetGroups.length === 0) {
    throw new Error("No external TestFlight beta groups found");
  }

  const attachedIds = new Set((build.relationships?.betaGroups?.data || []).map((g) => g.id));
  for (const group of targetGroups) {
    if (!attachedIds.has(group.id)) {
      for (let attempt = 1; ; attempt++) {
        const res = await asc(
          "POST",
          `/v1/betaGroups/${group.id}/relationships/builds`,
          { data: [{ type: "builds", id: buildId }] },
          [404, 409],
        );
        if (res.status !== 404) break;
        if (attempt >= 4) {
          throw new Error(`ASC POST /v1/betaGroups/${group.id}/relationships/builds failed (404): ${JSON.stringify(res.data)}`);
        }
        console.log(`Build ${buildArg} not yet attachable to group ${group.id}, retrying (${attempt}/4)...`);
        await sleep(5_000);
      }
    }
  }

  const { data: latestBeforeReview } = await asc(
    "GET",
    `/v1/builds/${buildId}?include=buildBetaDetail,betaAppReviewSubmission`,
  );
  const latestInc = new Map((latestBeforeReview.included || []).map((x) => [`${x.type}:${x.id}`, x]));
  const detailRef = latestBeforeReview.data?.relationships?.buildBetaDetail?.data;
  const externalState = detailRef ? latestInc.get(`buildBetaDetails:${detailRef.id}`)?.attributes?.externalBuildState : null;

  const alreadySubmittedStates = new Set([
    "IN_BETA_TESTING",
    "IN_BETA_REVIEW",
    "WAITING_FOR_BETA_REVIEW",
    "BETA_APPROVED",
  ]);
  if (!alreadySubmittedStates.has(externalState)) {
    await asc(
      "POST",
      "/v1/betaAppReviewSubmissions",
      {
        data: {
          type: "betaAppReviewSubmissions",
          relationships: {
            build: { data: { type: "builds", id: buildId } },
          },
        },
      },
      [409],
    );
  }

  const { data: finalResp } = await asc(
    "GET",
    `/v1/builds/${buildId}?include=buildBetaDetail,betaGroups,betaAppReviewSubmission,preReleaseVersion`,
  );
  const fInc = new Map((finalResp.included || []).map((x) => [`${x.type}:${x.id}`, x]));
  const fBuild = finalResp.data;
  const fBetaId = fBuild.relationships?.buildBetaDetail?.data?.id;
  const fPreId = fBuild.relationships?.preReleaseVersion?.data?.id;
  const fSubId = fBuild.relationships?.betaAppReviewSubmission?.data?.id;
  const fBeta = fBetaId ? fInc.get(`buildBetaDetails:${fBetaId}`)?.attributes : null;
  const fPre = fPreId ? fInc.get(`preReleaseVersions:${fPreId}`)?.attributes : null;
  const fSub = fSubId ? fInc.get(`betaAppReviewSubmissions:${fSubId}`)?.attributes : null;
  const fGroups = (fBuild.relationships?.betaGroups?.data || []).map((ref) => {
    const g = fInc.get(`betaGroups:${ref.id}`)?.attributes;
    return {
      name: g?.name,
      isInternal: Boolean(g?.isInternalGroup),
      publicLink: g?.publicLink || null,
    };
  });

  console.log(JSON.stringify({
    appVersion: fPre?.version || null,
    build: fBuild.attributes?.version,
    processingState: fBuild.attributes?.processingState,
    internalBuildState: fBeta?.internalBuildState || null,
    externalBuildState: fBeta?.externalBuildState || null,
    betaReviewState: fSub?.betaReviewState || null,
    groups: fGroups,
  }, null, 2));
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
