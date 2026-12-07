const messages = {
 zh: {
  heading: "让 Publy 送进草稿箱",
  detail: "连接一个有草稿接口权限的公众号。确认后，Publy 会把排好的内容送到它的草稿箱。",
  price: "¥29 / 月",
  terms: "每月最多成功投递 30 篇，到期可手动续费。",
  start: "用邮箱开通托管",
  close: "关闭",
  linkError: "无法打开浏览器。请复制开通链接，在浏览器中打开。"
 },
 en: {
  heading: "Send to WeChat drafts with Publy",
  detail: "Connect an Official Account with draft API access. After you confirm, Publy sends the formatted content to its drafts.",
  price: "¥29 / month",
  terms: "Up to 30 successful deliveries per month. Renew manually after expiry.",
  start: "Set up hosted delivery by email",
  close: "Close",
  linkError: "Could not open your browser. Copy the setup link and open it in your browser."
 }
};

export function installHostedOffer(getLanguage) {
 const dialog = document.getElementById("hosted-offer");
 const open = document.getElementById("hosted-open");
 const start = document.getElementById("hosted-start");
 const status = document.getElementById("hosted-link-status");

 open.addEventListener("click", () => {
  status.hidden = true;
  dialog.showModal();
 });
 document.getElementById("hosted-close").addEventListener("click", () => dialog.close());
 dialog.addEventListener("close", () => open.focus());

 if (Object.hasOwn(document.documentElement.dataset, "desktop")) {
  start.addEventListener("click", async event => {
   event.preventDefault();
   status.hidden = true;
   try {
    const result = await globalThis.glaze.api.systemOpenerOpenUrl({url: start.href});
    if (!result.ok) throw Error("Could not open browser");
   } catch {
    status.textContent = messages[getLanguage()].linkError + " " + start.href;
    status.hidden = false;
   }
  });
 }

 return () => {
  const copy = messages[getLanguage()];
  open.textContent = copy.heading;
  for (const name of ["heading", "detail", "price", "terms", "start", "close"]) {
   document.getElementById("hosted-" + name).textContent = copy[name];
  }
 };
}
