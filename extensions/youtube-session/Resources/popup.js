"use strict";

const connectButton = document.getElementById("connect");
const statusElement = document.getElementById("status");
const loginNames = new Set(["SID", "__Secure-1PSID", "__Secure-3PSID"]);
const t = (key) => browser.i18n.getMessage(key);

document.documentElement.lang = browser.i18n.getUILanguage();
for (const element of document.querySelectorAll("[data-message]")) {
  element.textContent = t(element.dataset.message);
}

function showFailure(key) {
  statusElement.textContent = t(key);
  connectButton.disabled = false;
}

function connect(cookies) {
  const now = Date.now() / 1000;
  const usable = cookies.filter((cookie) => {
    const domain = cookie.domain.toLowerCase().replace(/^\./, "");
    const expires = cookie.expirationDate;
    return ["youtube.com", "www.youtube.com"].includes(domain) && cookie.path === "/"
      && (expires === undefined || (Number.isFinite(expires) && expires > now));
  });

  if (!usable.some((cookie) => loginNames.has(cookie.name) && cookie.value.length > 0)) {
    showFailure("loginRequired");
    return;
  }

  const payload = {
    action: "connect",
    cookies: usable.map(({ name, value, domain, path, expirationDate }) => ({
      name, value, domain, path,
      ...(expirationDate === undefined ? {} : { expirationDate })
    }))
  };

  browser.runtime.sendNativeMessage("ai.qiaomu.subcast.mobile", payload).then(
    (response) => {
      if (response?.connected !== true || typeof response.importedAt !== "string"
          || !Number.isFinite(Date.parse(response.importedAt))) {
        showFailure("connectionFailed");
        return;
      }
      statusElement.textContent = t("connected");
      connectButton.disabled = false;
    },
    () => showFailure("connectionFailed")
  );
}

connectButton.addEventListener("click", () => {
  connectButton.disabled = true;
  statusElement.textContent = t("connecting");
  browser.cookies.getAll({ domain: "youtube.com", url: "https://www.youtube.com/" }).then(
    connect,
    () => showFailure("permissionRequired")
  );
});
