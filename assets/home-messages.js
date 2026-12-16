// Home messages (N, 13 December 2026): the card at the top of Home in the
// Nami app, written here and shown with no app update. Rows go to
// public.home_messages; the database decides who may write
// (public.is_content_editor()), and the app reads the live ones through
// public.home_messages(). Uses the article editor's sign-in and helpers
// (window.NamiEditorKit, set by editor.js).
(function () {
  "use strict";

  const K = window.NamiEditorKit;
  if (!K) return;
  const { sb, $, h, show, toast, plain, ask, SITE } = K;

  const CHIPS = { new: ["New", "periwinkle"], news: ["News", "teal"], tip: ["Tip", "sage"], heads_up: ["Heads up", "peach"] };
  const AUDIENCE = { everyone: "Everyone", free: "Free only", pro: "Pro only" };
  const APP_STORE = (window.NAMI_CONFIG && window.NAMI_CONFIG.appStore) || "https://apps.apple.com/gb/app/id6761417773";
  const LIMITS = { title: 60, body: 280, button: 28 };

  let rows = [];
  let m = null; // the message being edited
  let saved = ""; // the form as last saved, to spot unsaved changes
  let busy = false;

  // ---------- plain words ----------

  function messageError(error) {
    const text = String((error && (error.message || error.code)) || error || "");
    if ((error && error.code === "42P01") || /home_messages/.test(text) && /does not exist|not find/.test(text))
      return "Home messages aren't switched on in Nami's database yet. Ask Claude to run the Home messages update, then reload this page.";
    if ((error && error.code === "23514") || /check constraint/.test(text))
      return "Something in the form isn't allowed. Check the title, message, button link and dates.";
    return plain(error);
  }

  function setNote(kind, text) {
    $("messageError").hidden = kind !== "error" || !text;
    $("messageOk").hidden = kind !== "ok" || !text;
    if (kind === "error") $("messageError").textContent = text || "";
    if (kind === "ok") $("messageOk").textContent = text || "";
  }

  const when = (iso) =>
    new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  // The state a reader would see: Live, Scheduled, Ended (its date passed),
  // Taken down, On your phone only, Draft.
  function state(row) {
    const now = Date.now();
    if (row.status === "draft") return ["draft", "Draft"];
    if (row.status === "preview") return ["preview", "On your phone only"];
    if (row.status === "ended") return ["ended", "Taken down"];
    if (row.ends_at && Date.parse(row.ends_at) <= now) return ["ended", "Ended"];
    if (Date.parse(row.starts_at) > now) return ["scheduled", "Scheduled"];
    return ["live", "Live"];
  }

  function pill(row) {
    const [kind, label] = state(row);
    return h("span", { class: "ed-pill " + kind, text: label });
  }

  // ---------- the list ----------

  async function load() {
    const { data, error } = await sb.from("home_messages").select("*").order("created_at", { ascending: false });
    if (error) {
      rows = [];
      $("messagesError").textContent = messageError(error);
      $("messagesError").hidden = false;
      $("newMessage").disabled = true;
      return false;
    }
    $("messagesError").hidden = true;
    $("newMessage").disabled = false;
    rows = data || [];
    return true;
  }

  function drawList() {
    const list = $("messageList");
    list.replaceChildren();
    if (!rows.length) {
      list.append(h("li", { style: "padding:12px;color:var(--ink-soft)", text: "No messages yet. Press New message to write the first." }));
      return;
    }
    for (const row of rows) {
      const [kind] = state(row);
      const dates = row.ends_at ? when(row.starts_at) + " to " + when(row.ends_at) : "From " + when(row.starts_at);
      const meta = h("span", { class: "hm-row-meta", text: AUDIENCE[row.audience] + " · " + (kind === "draft" || kind === "preview" ? "Not published" : dates) });
      const main = h("span", { class: "hm-row-main" }, [h("strong", { text: row.title }), meta]);
      const button = h("button", { type: "button" }, [main, h("span", { class: "ed-spacer" }), pill(row)]);
      button.onclick = () => openEditor(row);
      list.append(h("li", {}, [button]));
    }
  }

  // ---------- the form ----------

  function blank() {
    return {
      id: null, status: "draft", chip: "new", title: "", body: "",
      hasButton: false, button_title: "", button_url: "",
      audience: "everyone", startMode: "now", starts_at: "", endMode: "never", ends_at: "", doodle: null,
    };
  }

  function fromRow(row) {
    return {
      id: row.id, status: row.status, chip: row.chip, title: row.title, body: row.body,
      hasButton: !!row.button_url, button_title: row.button_title || "", button_url: row.button_url || "",
      audience: row.audience,
      startMode: row.status === "live" || Date.parse(row.starts_at) > Date.now() ? "at" : "now",
      starts_at: row.starts_at, endMode: row.ends_at ? "at" : "never", ends_at: row.ends_at || "", doodle: row.doodle || null,
    };
  }

  // datetime-local wants local time without a zone.
  function toLocalInput(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  const fromLocalInput = (value) => (value ? new Date(value).toISOString() : "");

  const snapshot = () => JSON.stringify(m);
  const isDirty = () => m && snapshot() !== saved;

  function pressed(groupId, attr, value) {
    for (const b of $(groupId).querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset[attr] === value));
  }

  function fillForm() {
    pressed("mChip", "chip", m.chip);
    pressed("mAudience", "audience", m.audience);
    $("mTitle").value = m.title;
    $("mBody").value = m.body;
    $("mHasButton").checked = m.hasButton;
    $("mButtonFields").hidden = !m.hasButton;
    $("mButtonTitle").value = m.button_title;
    $("mButtonUrl").value = m.button_url;
    document.querySelector('input[name="mStart"][value="' + m.startMode + '"]').checked = true;
    document.querySelector('input[name="mEnd"][value="' + m.endMode + '"]').checked = true;
    $("mStartsAt").value = toLocalInput(m.starts_at);
    $("mEndsAt").value = toLocalInput(m.ends_at);
    fillArticles();
    drawDoodles();
    drawCounts();
    drawButtons();
    drawPreview();
  }

  function fillArticles() {
    const select = $("mArticle");
    select.replaceChildren(h("option", { value: "", text: "Choose an article…" }));
    const published = (K.articles() || []).filter((a) => a.status === "published").sort((a, b) => String(a.title).localeCompare(String(b.title)));
    for (const a of published) select.append(h("option", { value: a.id, text: a.title }));
    const match = published.find((a) => m.button_url === SITE + "/reads/?id=" + a.id);
    select.value = match ? match.id : "";
  }

  function drawDoodles() {
    const grid = $("mDoodles");
    grid.replaceChildren();
    const none = h("button", { class: "ed-doodle", type: "button", "aria-pressed": String(!m.doodle) }, [h("div", { class: "none", text: "None" }), h("span", { text: "No doodle" })]);
    none.onclick = () => { m.doodle = null; drawDoodles(); drawPreview(); };
    grid.append(none);
    const list = (window.NAMI_DOODLES && window.NAMI_DOODLES.list) || [];
    for (const [key, label] of list) {
      const cover = h("div", { class: "cover tint-" + CHIPS[m.chip][1] });
      cover.innerHTML = window.NAMI_DOODLES.svg[key] || "";
      const b = h("button", { class: "ed-doodle", type: "button", "aria-pressed": String(m.doodle === key) }, [cover, h("span", { text: label })]);
      b.onclick = () => { m.doodle = key; drawDoodles(); drawPreview(); };
      grid.append(b);
    }
  }

  function drawCounts() {
    $("mTitleCount").textContent = m.title.length + " of " + LIMITS.title + " letters. Keep it short: it's the line people read first.";
    $("mBodyCount").textContent = m.body.length + " of " + LIMITS.body + " letters. One or two sentences reads best.";
  }

  // The buttons that fit where the message is: a draft can be previewed
  // and published; a live one can be changed, posted again or taken down.
  function drawButtons() {
    const isNew = !m.id;
    const live = m.status === "live";
    const ended = m.status === "ended";
    $("messageEditorTitle").textContent = isNew ? "New message" : live ? "Live message" : ended ? "Taken down" : "Edit message";
    const status = $("messageStatus");
    status.replaceChildren();
    if (!isNew) status.append(pill(rows.find((r) => r.id === m.id) || { status: m.status, starts_at: m.starts_at, ends_at: m.ends_at }));
    $("mSaveDraft").hidden = live || ended;
    $("mPreviewPhone").hidden = live || ended;
    $("mPreviewPhone").textContent = m.status === "preview" ? "Update the preview on my iPhone" : "Preview on my iPhone";
    $("mPublish").textContent = live ? "Save changes" : ended ? "Publish again" : "Publish";
    $("mTakeDown").hidden = !live;
    $("mRepost").hidden = !(live || ended);
    $("mDelete").hidden = isNew || live;
    $("mLiveNote").hidden = !live;
  }

  // ---------- the preview ----------

  function card(scheme) {
    const [chipTitle, tint] = CHIPS[m.chip];
    const title = m.title.trim();
    const body = m.body.trim();
    if (!title && !body) return h("p", { class: "hm-empty-preview", text: "Start typing and the card shows here." });
    const top = h("div", { class: "hm-top" }, [h("span", { class: "hm-chip", text: chipTitle })]);
    if (m.status === "preview") top.append(h("span", { class: "hm-tag", text: "Preview: only you can see this" }));
    const words = h("div", { class: "hm-words" }, [
      h("p", { class: "hm-title", text: title || "Your title" }),
      h("p", { class: "hm-text", text: body || "Your message" }),
    ]);
    const row = h("div", { class: "hm-body" }, [words]);
    if (m.doodle && window.NAMI_DOODLES && window.NAMI_DOODLES.svg[m.doodle]) {
      const art = h("div", { class: "hm-art" });
      art.innerHTML = window.NAMI_DOODLES.svg[m.doodle];
      row.append(art);
    }
    const parts = [top, row];
    if (m.hasButton) {
      parts.push(h("div", { class: "hm-cta", text: m.button_title.trim() || "Button words" }));
      parts.push(h("div", { class: "hm-quiet", text: "Got it" }));
    } else {
      parts.push(h("div", { class: "hm-cta", text: "Got it" }));
    }
    const c = h("div", { class: "hm-card tint-" + tint, role: "img", "aria-label": scheme + " preview: " + chipTitle + ". " + title + ". " + body }, parts);
    return c;
  }

  function drawPreview() {
    for (const [id, scheme] of [["mPreviewLight", "Light"], ["mPreviewDark", "Dark"]]) {
      const box = $(id);
      box.replaceChildren(card(scheme), h("div", { class: "hm-ghost", text: "SPENDING" }));
    }
  }

  // ---------- checks ----------

  function problems(publishing) {
    const out = [];
    if (!m.title.trim()) out.push("Add a title.");
    if (!m.body.trim()) out.push("Add a message.");
    if (m.hasButton) {
      if (!m.button_title.trim()) out.push("Add the button's words, or untick the button.");
      if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(m.button_url.trim())) out.push("The button's link must be a full web address starting https://.");
    }
    if (m.startMode === "at" && !m.starts_at) out.push("Pick when it starts, or choose As soon as it's published.");
    if (m.endMode === "at") {
      if (!m.ends_at) out.push("Pick when it ends, or choose When I take it down.");
      else {
        const start = m.startMode === "at" && m.starts_at ? Date.parse(m.starts_at) : Date.now();
        if (Date.parse(m.ends_at) <= start) out.push("The end has to be after the start.");
        else if (publishing && Date.parse(m.ends_at) <= Date.now()) out.push("The end date has already passed.");
      }
    }
    return out;
  }

  function payload(status) {
    const startsAt = m.startMode === "at" && m.starts_at ? m.starts_at
      : status === "live" && m.status === "live" && m.starts_at ? m.starts_at
      : new Date().toISOString();
    return {
      status,
      chip: m.chip,
      title: m.title.trim(),
      body: m.body.trim(),
      button_title: m.hasButton ? m.button_title.trim() : null,
      button_url: m.hasButton ? m.button_url.trim() : null,
      doodle: m.doodle,
      audience: m.audience,
      starts_at: startsAt,
      ends_at: m.endMode === "at" ? m.ends_at || null : null,
    };
  }

  async function save(status, okText) {
    if (busy) return false;
    const found = problems(status === "live");
    if (found.length) {
      setNote("error", found.join(" "));
      return false;
    }
    busy = true;
    setNote("", "");
    const body = payload(status);
    const request = m.id
      ? sb.from("home_messages").update(body).eq("id", m.id).select().single()
      : sb.from("home_messages").insert(body).select().single();
    const { data, error } = await request;
    busy = false;
    if (error) {
      setNote("error", messageError(error));
      return false;
    }
    await load();
    m = fromRow(data);
    saved = snapshot();
    fillForm();
    drawList();
    setNote("ok", okText);
    toast(okText);
    return true;
  }

  // ---------- opening and closing ----------

  function openEditor(row) {
    m = row ? fromRow(row) : blank();
    saved = row ? snapshot() : "";
    setNote("", "");
    fillForm();
    $("messageEditor").hidden = false;
    $("messageEditor").scrollIntoView({ behavior: "smooth", block: "start" });
    if (!row) $("mTitle").focus();
  }

  async function closeEditor() {
    if (isDirty() && (m.title || m.body) && !(await ask("Close without saving?", "Your latest changes to this message will be lost.", "Close"))) return false;
    m = null;
    saved = "";
    $("messageEditor").hidden = true;
    return true;
  }

  // ---------- wiring ----------

  $("openMessages").onclick = async () => {
    show("viewMessages");
    $("messageEditor").hidden = true;
    m = null;
    $("messageList").replaceChildren(h("li", { style: "padding:12px;color:var(--ink-soft)", text: "Loading…" }));
    await load();
    drawList();
  };
  $("messagesBack").onclick = async () => {
    if (m && !(await closeEditor())) return;
    K.backHome();
  };
  $("newMessage").onclick = async () => {
    if (m && !(await closeEditor())) return;
    openEditor(null);
  };
  $("mCancel").onclick = closeEditor;

  for (const b of $("mChip").querySelectorAll("button"))
    b.onclick = () => { m.chip = b.dataset.chip; pressed("mChip", "chip", m.chip); drawDoodles(); drawPreview(); };
  for (const b of $("mAudience").querySelectorAll("button"))
    b.onclick = () => { m.audience = b.dataset.audience; pressed("mAudience", "audience", m.audience); };

  $("mTitle").oninput = () => { m.title = $("mTitle").value; drawCounts(); drawPreview(); };
  $("mBody").oninput = () => { m.body = $("mBody").value; drawCounts(); drawPreview(); };
  $("mHasButton").onchange = () => { m.hasButton = $("mHasButton").checked; $("mButtonFields").hidden = !m.hasButton; drawPreview(); };
  $("mButtonTitle").oninput = () => { m.button_title = $("mButtonTitle").value; drawPreview(); };
  $("mButtonUrl").oninput = () => { m.button_url = $("mButtonUrl").value; $("mArticle").value = ""; };
  $("mArticle").onchange = () => {
    const id = $("mArticle").value;
    if (!id) return;
    m.button_url = SITE + "/reads/?id=" + id;
    $("mButtonUrl").value = m.button_url;
    if (!m.button_title.trim()) { m.button_title = "Read the article"; $("mButtonTitle").value = m.button_title; }
    drawPreview();
  };
  $("mAppStore").onclick = () => {
    m.button_url = APP_STORE;
    $("mButtonUrl").value = APP_STORE;
    $("mArticle").value = "";
    if (!m.button_title.trim()) { m.button_title = "Update Nami"; $("mButtonTitle").value = m.button_title; }
    drawPreview();
  };
  for (const r of document.querySelectorAll('input[name="mStart"]')) r.onchange = () => { m.startMode = r.value; };
  for (const r of document.querySelectorAll('input[name="mEnd"]')) r.onchange = () => { m.endMode = r.value; };
  $("mStartsAt").oninput = () => {
    m.starts_at = fromLocalInput($("mStartsAt").value);
    m.startMode = "at";
    document.querySelector('input[name="mStart"][value="at"]').checked = true;
  };
  $("mEndsAt").oninput = () => {
    m.ends_at = fromLocalInput($("mEndsAt").value);
    m.endMode = "at";
    document.querySelector('input[name="mEnd"][value="at"]').checked = true;
  };

  $("mSaveDraft").onclick = () => save("draft", "Draft saved. Nobody sees it yet.");
  $("mPreviewPhone").onclick = () =>
    save("preview", "Ready on your iPhone. Open Home in Nami (signed in with this account). It can take up to 10 minutes; signing out and in again shows it at once.");

  $("mPublish").onclick = async () => {
    const found = problems(true);
    if (found.length) return setNote("error", found.join(" "));
    const live = m.status === "live";
    const who = AUDIENCE[m.audience].replace(" only", " users only").replace("Everyone", "everyone");
    const start = m.startMode === "at" && m.starts_at ? "from " + when(m.starts_at) : "straight away";
    const go = live
      ? await ask("Save changes to the live message?", "Phones pick up the change within about 10 minutes. People who already tapped Got it won't see it again.", "Save changes")
      : await ask("Publish this message?", "It shows at the top of Home for " + who + ", " + start + ", until they tap Got it" + (m.endMode === "at" && m.ends_at ? " or " + when(m.ends_at) : "") + ".", "Publish");
    if (!go) return;
    await save("live", live ? "Changes saved. Phones pick them up within about 10 minutes." : "Published. It reaches phones the next time Home opens, within about 10 minutes.");
  };

  $("mTakeDown").onclick = async () => {
    if (!(await ask("Take this message down?", "It disappears from every phone the next time the app checks, within about 10 minutes.", "Take down"))) return;
    await save("ended", "Taken down.");
  };

  $("mRepost").onclick = async () => {
    if (isDirty() && !(await ask("Post again without saving?", "Changes you haven't saved go into the new copy only.", "Post again"))) return;
    const copy = { ...m, id: null, status: "draft", startMode: "now", starts_at: "" };
    if (copy.endMode === "at" && copy.ends_at && Date.parse(copy.ends_at) <= Date.now()) { copy.endMode = "never"; copy.ends_at = ""; }
    m = copy;
    saved = "";
    fillForm();
    setNote("ok", "A new copy, as a draft. Publish it to show it to everyone again, including people who tapped Got it on the old one.");
  };

  $("mDelete").onclick = async () => {
    if (!m.id || !(await ask("Delete this message?", "It's removed for good. This can't be undone.", "Delete"))) return;
    const { error } = await sb.from("home_messages").delete().eq("id", m.id);
    if (error) return setNote("error", messageError(error));
    m = null;
    $("messageEditor").hidden = true;
    await load();
    drawList();
    toast("Message deleted.");
  };

  window.addEventListener("beforeunload", (event) => {
    if (isDirty() && m && (m.title || m.body)) { event.preventDefault(); event.returnValue = ""; }
  });
})();
