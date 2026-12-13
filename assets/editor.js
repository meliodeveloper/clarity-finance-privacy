// Nami's article editor. Signs in with Supabase (email and password),
// lists every article, and writes them straight to public.articles. The
// database decides who may write (public.content_editors); this page only
// draws the forms. Pictures go to the article-images storage bucket.
(function () {
  "use strict";

  const CFG = window.NAMI_CONFIG;
  const SITE = CFG.site;
  const EDITOR_URL = SITE + "/reads/editor/";
  const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      // No cross-tab lock. In Safari on iPhone a tab left in the background
      // can hold the browser's lock for good, and every other tab then
      // waits on it forever: a blank editor. One person edits here, so the
      // lock buys nothing.
      lock: (_name, _timeout, fn) => fn(),
    },
  });
  const $ = (id) => document.getElementById(id);
  let shown = false; // a view other than "Loading" has been drawn

  const SCENES = [
    ["", "Topic scene"],
    ["reads", "Reads"],
    ["topic-pay-tax", "Pay & tax"],
    ["topic-spending", "Spending"],
    ["topic-borrowing", "Borrowing"],
    ["topic-saving", "Saving"],
    ["tax-code", "Tax code"],
    ["payslip", "Payslip"],
    ["student-loan", "Student loan"],
    ["pension-match", "Pension"],
    ["new-tax-year", "New tax year"],
    ["last-week", "Payday"],
    ["subscriptions", "Subscriptions"],
    ["overdraft-fees", "Overdraft"],
    ["pay-later", "Pay later"],
    ["emergency-pot", "Emergency pot"],
  ];
  const FEET = [
    ["payslip", "A payslip"],
    ["budget", "Budget"],
    ["income", "Income"],
    ["net_wealth", "Net Wealth"],
    ["subscriptions", "Subscriptions"],
    ["insights_fees", "Fees, on Insights"],
    ["account_credit", "A credit or pay later account"],
  ];
  const SIGNALS = [
    ["payslip_tax_code_unusual", "Their saved tax code is not the standard one"],
    ["payslip_first_read", "They've read a payslip in Nami"],
    ["payslip_student_loan", "Their job has a student loan plan saved"],
    ["payslip_pension", "Their job has a workplace pension saved"],
    ["budget_ahead_of_spread", "Their budget is running ahead of an even spread"],
    ["subscriptions_four_plus", "They pay for four or more subscriptions"],
    ["fees_this_month", "They paid fees or interest this month"],
    ["flex_account", "They have a pay later account in Nami"],
    ["season_new_tax_year", "It's the new tax year season (15 March to 30 April)"],
  ];
  const NUMBERS = [
    ["none", "No box"],
    ["tax_code", "Their tax code"],
    ["payslip_deductions", "Their payslip deductions"],
    ["student_loan_payslip", "Their student loan on a payslip"],
    ["pension_payslip", "Their pension on a payslip"],
    ["budget_pace", "Their budget pace"],
    ["subscriptions_month", "Their subscriptions this month"],
    ["fees_month", "Their fees this month"],
    ["flex_balance", "Their pay later balance"],
  ];

  let user = null;
  let articles = [];
  let writers = []; // outside writers, such as GrokBot (Writers page)
  let notes = []; // their topic ideas and suggested rule changes
  let topicRows = []; // public.read_topics, in order (the Topics screen)
  let topicsLive = false; // false when the table couldn't be read (before its migration)
  let filter = "all";
  let model = null; // the article being edited
  let originalId = null; // its id in the database, or null when new
  let dirty = false;
  let busy = false;

  // ---------- small helpers ----------

  function show(view) {
    shown = true;
    for (const id of ["viewLoading", "viewSignIn", "viewNewPassword", "viewNotEditor", "viewHome", "viewEdit", "viewWriters", "viewTopics", "viewMessages"])
      $(id).hidden = id !== view;
    window.scrollTo(0, 0);
  }

  function toast(text) {
    const t = $("toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 2600);
  }

  function setError(id, text) {
    $(id).textContent = text || "";
    $(id).hidden = !text;
  }

  // Database and network errors in plain words.
  function plain(error) {
    const message = String((error && (error.message || error.error_description)) || error || "");
    const code = error && error.code;
    if (code === "23505" || /duplicate key/.test(message)) return "Another article already uses this address. Pick a different one.";
    if (/address cannot change/.test(message)) return "The address can't change once an article has been published.";
    if (code === "42501" || /row-level security|permission denied/.test(message))
      return "This login isn't allowed to change articles. Sign out and in again, or ask Claude to check your editor access.";
    if (code === "23514" || /check constraint/.test(message)) return "Something in the form isn't allowed. Check the title, address and dates.";
    if (/Invalid login credentials/.test(message)) return "That email and password don't match. Try again, or reset your password.";
    if (/Failed to fetch|NetworkError|Load failed/.test(message)) return "Couldn't reach Nami's server. Check your connection and try again.";
    if (/Password should be/.test(message)) return "Use a password of at least 8 characters.";
    if (/already registered/.test(message)) return "There's already a login with this email. Sign in instead.";
    if (/rate limit|too many|security purposes/i.test(message))
      return "Too many emails were sent just now. Wait a few minutes, then try again.";
    return message || "Something went wrong. Try again.";
  }

  function slugify(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/^the basics:\s*/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/g, "");
  }

  function ago(iso) {
    if (!iso) return "";
    const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
    if (seconds < 90) return "just now";
    if (seconds < 3600) return Math.round(seconds / 60) + " min ago";
    if (seconds < 86400) return Math.round(seconds / 3600) + " h ago";
    return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }

  function today() {
    return new Date().toISOString().slice(0, 10);
  }

  function readLink(id) {
    return SITE + "/reads/?id=" + id;
  }

  // ---------- signing in ----------

  // link: email a one-time sign-in link to an existing Nami account (the
  // founder signs in to the app with Apple, so there is no password).
  // signin, create, reset: the email and password login, kept as a fallback.
  let mode = "link";

  function setMode(next) {
    mode = next;
    setError("signInError", "");
    $("signInOk").hidden = true;
    const usesPassword = next === "signin" || next === "create";
    $("passwordField").hidden = !usesPassword;
    $("password").required = usesPassword;
    $("password").autocomplete = next === "create" ? "new-password" : "current-password";
    $("signInTitle").textContent =
      next === "create" ? "Create a password login" : next === "reset" ? "Reset your password" : "Sign in to write articles";
    $("signInHint").textContent =
      next === "link"
        ? "Use the email of your Nami account. We'll email you a link that signs you in, with no password."
        : next === "create"
        ? "Pick an email you read and a password of at least 8 characters. This login is only for writing articles."
        : next === "reset"
        ? "We'll email you a link to choose a new password."
        : "Use the email and password of your editor login.";
    $("signInButton").textContent =
      next === "link" ? "Email me a sign-in link" : next === "create" ? "Create login" : next === "reset" ? "Email me a link" : "Sign in";
    $("toPassword").hidden = next !== "link";
    $("toLink").hidden = next !== "signin";
    $("toCreate").hidden = next !== "signin";
    $("toReset").hidden = next !== "signin";
    $("toSignIn").hidden = next !== "create" && next !== "reset";
  }

  $("toPassword").onclick = () => setMode("signin");
  $("toLink").onclick = () => setMode("link");
  $("toCreate").onclick = () => setMode("create");
  $("toReset").onclick = () => setMode("reset");
  $("toSignIn").onclick = () => setMode("signin");

  $("signInForm").onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    setError("signInError", "");
    const email = $("email").value.trim();
    const password = $("password").value;
    try {
      if (mode === "link") {
        // Only signs in to an account that already exists; never makes one.
        const { error } = await sb.auth.signInWithOtp({
          email,
          options: { shouldCreateUser: false, emailRedirectTo: EDITOR_URL },
        });
        // An email with no account gets the same answer, so this page
        // never tells anyone which emails have a Nami account.
        if (error && !/signups not allowed|not found/i.test(error.message || "")) throw error;
        $("signInOk").textContent =
          "If that email has a Nami account, a sign-in link is on its way. Open it in this browser. Each link works once.";
        $("signInOk").hidden = false;
      } else if (mode === "create") {
        const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: EDITOR_URL } });
        if (error) throw error;
        if (!data.session) {
          $("signInOk").textContent = "Check your email and press the link to finish, then sign in here.";
          $("signInOk").hidden = false;
          setMode("signin");
          $("signInOk").hidden = false;
        }
      } else if (mode === "reset") {
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: EDITOR_URL });
        if (error) throw error;
        setMode("signin");
        $("signInOk").textContent = "If there's a login for that email, a reset link is on its way.";
        $("signInOk").hidden = false;
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (error) {
      setError("signInError", plain(error));
    } finally {
      busy = false;
    }
  };

  $("newPasswordForm").onsubmit = async (event) => {
    event.preventDefault();
    const { error } = await sb.auth.updateUser({ password: $("newPassword").value });
    if (error) return setError("newPasswordError", plain(error));
    toast("Password saved");
    route();
  };

  $("signOut").onclick = async () => {
    if (dirty && !(await ask("Sign out without saving?", "Your latest changes to this article will be lost.", "Sign out"))) return;
    dirty = false;
    await sb.auth.signOut();
  };

  let recovering = false;
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") {
      recovering = true;
      user = session && session.user;
      show("viewNewPassword");
      return;
    }
    const next = session ? session.user : null;
    const changed = (next && next.id) !== (user && user.id);
    user = next;
    $("who").textContent = user ? user.email : "";
    $("signOut").hidden = !user;
    if ((event === "INITIAL_SESSION" || changed) && !recovering) route();
  });

  async function route() {
    try {
      await routeNow();
    } catch (error) {
      setMode("link");
      show("viewSignIn");
      setError("signInError", plain(error));
    }
  }

  async function routeNow() {
    recovering = false;
    if (!user) {
      setMode("link");
      return show("viewSignIn");
    }
    const { data, error } = await sb.from("content_editors").select("user_id").eq("user_id", user.id).maybeSingle();
    if (error || !data) {
      $("editorLine").textContent = "Make " + user.email + " an article editor (" + user.id + ")";
      return show("viewNotEditor");
    }
    await loadList();
    const wanted = new URLSearchParams(location.search).get("edit");
    if (wanted && articles.some((a) => a.id === wanted)) openArticle(wanted);
    else show("viewHome");
  }

  $("copyLine").onclick = async () => {
    try {
      await navigator.clipboard.writeText($("editorLine").textContent);
      toast("Copied");
    } catch (_) {
      toast("Select the line and copy it");
    }
  };
  $("recheck").onclick = () => route();

  // ---------- the list ----------

  async function loadList() {
    setError("homeError", "");
    const { data, error } = await sb
      .from("articles")
      .select("id,status,listed,title,dek,topic,art,sort_order,updated_at,minutes,sections,sources,checked,related,review_state,written_by")
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true });
    if (error) {
      setError("homeError", plain(error));
      articles = [];
    } else {
      articles = data;
    }
    await loadTopics();
    await loadWriters();
    drawList();
  }

  async function loadWriters() {
    const { data, error } = await sb
      .from("article_writers")
      .select("id,name,key_hint,created_at,last_used_at,turned_off_at")
      .order("created_at", { ascending: true });
    writers = error ? [] : data || [];
    const n = await sb
      .from("article_writer_notes")
      .select("id,writer_id,kind,title,detail,sources,status,created_at")
      .in("status", ["open", "suggested"])
      .order("created_at", { ascending: false });
    notes = n.error ? [] : n.data || [];
    const waiting = notes.filter((x) => x.kind === "practice").length;
    $("writersCount").textContent = waiting ? " (" + waiting + " to check)" : "";
  }

  function writerName(id) {
    const w = writers.find((x) => x.id === id);
    return w ? w.name : "a writer";
  }

  function drawList() {
    const list = $("articleList");
    list.replaceChildren();
    const waiting = articles.filter((a) => a.review_state === "waiting").length;
    $("reviewCount").textContent = waiting ? " (" + waiting + ")" : "";
    const shown = articles.filter((a) =>
      filter === "all"
        ? true
        : filter === "explainer"
        ? a.listed === false
        : filter === "review"
        ? a.review_state === "waiting" || a.review_state === "changes"
        : a.status === filter
    );
    if (!shown.length) {
      const li = document.createElement("li");
      li.style.cssText = "padding:12px;color:var(--ink-soft)";
      li.textContent = articles.length ? "Nothing here." : "No articles yet. Press New article to write the first.";
      list.append(li);
      return;
    }
    for (const a of shown) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      const img = document.createElement("img");
      img.src = window.NamiReads.artURL(a, true);
      img.alt = "";
      const text = document.createElement("div");
      const title = document.createElement("div");
      title.className = "t";
      title.textContent = a.title;
      const meta = document.createElement("div");
      meta.className = "m";
      const span = (text) => {
        const node = document.createElement("span");
        node.textContent = text;
        return node;
      };
      meta.append(pill(a.status));
      if (a.status !== "published" && a.review_state) meta.append(pill(a.review_state));
      if (a.listed === false) meta.append(pill("explainer"));
      if (a.written_by) meta.append(span("By " + writerName(a.written_by)));
      meta.append(span(window.NamiReads.topicTitle(a.topic)), span("Edited " + ago(a.updated_at)));
      text.append(title, meta);
      button.append(img, text);
      button.onclick = () => openArticle(a.id);
      li.append(button);
      list.append(li);
    }
  }

  function pill(kind) {
    const span = document.createElement("span");
    span.className = "ed-pill " + kind;
    span.textContent = {
      published: "Published",
      draft: "Draft",
      explainer: "Explainer",
      waiting: "Waiting for review",
      changes: "Sent back",
    }[kind] || kind;
    return span;
  }

  $("filters").onclick = (event) => {
    const button = event.target.closest("button[data-filter]");
    if (!button) return;
    filter = button.dataset.filter;
    for (const b of $("filters").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === button));
    drawList();
  };

  $("newArticle").onclick = () => {
    originalId = null;
    model = {
      id: "",
      status: "draft",
      listed: true,
      title: "",
      dek: "",
      topic: (window.NamiReads.topics()[0] || {}).id || "pay_tax",
      art: null,
      sort_order: 1000,
      minutes: null,
      shows_when: [],
      foot_of: [],
      your_numbers: "none",
      ask: "",
      related: [],
      sources: [],
      sections: [{ heading: "", text: "" }],
      checked: today(),
      review_by: null,
      min_app_version: null,
      published_at: null,
    };
    dirty = false;
    drawForm();
    show("viewEdit");
    $("fTitle").focus();
  };

  // ---------- topics ----------

  const OLD_TOPICS = [
    ["pay_tax", "Pay & tax"],
    ["spending", "Spending"],
    ["borrowing", "Borrowing"],
    ["saving", "Saving"],
  ];
  const BUILT_IN = OLD_TOPICS.map((t) => t[0]);
  const TOPIC_COLUMNS = "id,title,sort_order,doodle,tint,symbol,legacy_topic";
  let drawingsLive = false; // false before read_topics.doodle_art exists

  async function loadTopics() {
    const query = (columns) => sb.from("read_topics").select(columns).order("sort_order", { ascending: true }).order("id", { ascending: true });
    // A topic's own drawing (doodle_art) came with a later migration; until
    // it has run, the list without it.
    let { data, error } = await query(TOPIC_COLUMNS + ",doodle_art");
    drawingsLive = !error;
    if (error) ({ data, error } = await query(TOPIC_COLUMNS));
    if (error || !Array.isArray(data) || !data.length) {
      topicsLive = false;
      topicRows = window.NamiReads.setTopics(window.NamiReads.SEED_TOPICS).map((t) => ({ ...t, symbol: "book", legacy_topic: null }));
    } else {
      topicsLive = true;
      window.NamiReads.setTopics(data);
      topicRows = data.map((t) => ({ ...t }));
    }
  }

  // The article form's Topic choice, from the list; an article whose topic
  // isn't in it still shows its own.
  function fillTopics(current) {
    const list = window.NamiReads.topics();
    const select = $("fTopic");
    const options = list.map((t) => new Option(t.title, t.id));
    if (current && !list.some((t) => t.id === current)) options.push(new Option(current + " (not in the list)", current));
    select.replaceChildren(...options);
    select.value = current || (list[0] && list[0].id) || "";
  }

  // The painted scene for "Topic scene": the four old topics have their own,
  // another topic uses the one it is filed under on older apps, else Reads.
  function topicSceneName(topic) {
    const row = topicRows.find((t) => t.id === topic) || window.NamiReads.topicById(topic);
    return window.NamiReads.topicScene(topic, row && row.legacy_topic);
  }

  // ---------- one article ----------

  let opening = null;
  async function openArticle(id) {
    if (opening === id) return;
    opening = id;
    let data, error;
    try {
      ({ data, error } = await sb.from("articles").select("*").eq("id", id).maybeSingle());
    } finally {
      opening = null;
    }
    if (error || !data) {
      setError("homeError", error ? plain(error) : "That article isn't there any more.");
      return show("viewHome");
    }
    originalId = data.id;
    model = data;
    if (!Array.isArray(model.sections) || !model.sections.length) model.sections = [{ heading: "", text: "" }];
    dirty = false;
    drawForm();
    show("viewEdit");
    if (hasChartBlocks()) {
      try {
        if (await drawCharts()) {
          drawSections();
          changed();
          toast("Charts drawn. Save to keep them.");
        }
      } catch (error) {
        setError("editError", "A chart didn't draw. " + plain(error));
      }
    }
  }

  $("backHome").onclick = async () => {
    if (dirty && !(await ask("Leave without saving?", "Your latest changes to this article will be lost.", "Leave"))) return;
    dirty = false;
    await loadList();
    history.replaceState(null, "", EDITOR_URL);
    show("viewHome");
  };

  function drawForm() {
    setError("editError", "");
    const published = model.status === "published";
    $("fTitle").value = model.title || "";
    $("fDek").value = model.dek || "";
    $("fListed").value = String(model.listed !== false);
    fillTopics(model.topic);
    $("fId").value = model.id || "";
    // Fixed from the first save, so links, history and the app's ticks all
    // keep pointing at the same article.
    $("fId").disabled = !!originalId;
    $("idHint").textContent = originalId
      ? "The address is fixed once an article is saved: " + readLink(model.id)
      : "Lower case words and hyphens. It's part of the link, so it can't change after the first save.";
    $("fChecked").value = model.checked || "";
    $("fReviewBy").value = model.review_by || "";
    $("fOrder").value = model.sort_order ?? 1000;
    $("fAsk").value = model.ask || "";
    $("fRelated").value = (model.related || []).join(", ");
    $("fMinVersion").value = model.min_app_version || "";
    drawChecks("fFoot", FEET, model.foot_of || []);
    drawChecks("fShows", SIGNALS, model.shows_when || []);
    const numbers = $("fNumbers");
    numbers.replaceChildren(...NUMBERS.map(([v, l]) => new Option(l, v)));
    numbers.value = model.your_numbers || "none";
    madeArt = null;
    $("artOptions").replaceChildren();
    $("artOptions").hidden = true;
    setError("artError", "");
    drawScenes();
    drawSections();
    drawSources();
    $("appCard").hidden = model.listed === false;
    $("dangerCard").hidden = !originalId;
    $("editStatus").replaceChildren(pill(published ? "published" : "draft"));
    $("unpublish").hidden = !published;
    $("saveDraft").textContent = published ? "Save changes" : "Save draft";
    $("saveDraft").classList.toggle("primary", published);
    $("publish").hidden = published;
    $("openOnSite").hidden = !published;
    $("openOnSite").href = readLink(model.id);
    $("showHistory").hidden = !originalId;
    drawReview();
    if (originalId) history.replaceState(null, "", EDITOR_URL + "?edit=" + encodeURIComponent(originalId));
    drawPreview();
  }

  function drawChecks(id, options, chosen) {
    const box = $(id);
    box.replaceChildren();
    for (const [value, label] of options) {
      const l = document.createElement("label");
      const c = document.createElement("input");
      c.type = "checkbox";
      c.value = value;
      c.checked = chosen.includes(value);
      c.onchange = () => {
        const list = new Set(id === "fFoot" ? model.foot_of : model.shows_when);
        c.checked ? list.add(value) : list.delete(value);
        if (id === "fFoot") model.foot_of = [...list];
        else model.shows_when = [...list];
        changed(false);
      };
      l.append(c, document.createTextNode(label));
      box.append(l);
    }
  }

  function drawScenes() {
    const box = $("scenes");
    box.replaceChildren();
    const choices = SCENES.slice();
    // Art made for this article comes first, so it stays pickable after
    // choosing a stock scene.
    const made = madeArt || (isMadeArt(model.art) ? model.art : null);
    if (made) choices.unshift([made, "Your art"]);
    for (const [value, label] of choices) {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("aria-pressed", String((model.art || "") === value));
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.src = isMadeArt(value)
        ? value.replace(/\.jpg$/, "-thumb.jpg")
        : SITE + "/reads/art/" + (value || topicSceneName(model.topic)) + "-thumb.jpg";
      const span = document.createElement("span");
      span.textContent = label;
      b.append(img, span);
      b.onclick = () => {
        model.art = value || null;
        drawScenes();
        changed();
      };
      box.append(b);
    }
  }

  // ---------- generated art ----------

  // The model picks colours and shapes for the same layered landscape the
  // reads use (supabase/functions/article-art); it's drawn here with the
  // site's own drawing code and uploaded only when picked.
  let madeArt = null; // the art made in this visit, kept pickable

  function isMadeArt(value) {
    return typeof value === "string" && value.startsWith(window.NamiReads.MADE_ART);
  }

  async function generateArt() {
    const prompt = $("artPrompt").value.replace(/\s+/g, " ").trim();
    setError("artError", "");
    if (!prompt) return setError("artError", "Describe the art you'd like, in a few words.");
    const button = $("artGenerate");
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Generating…";
    try {
      const { data, error } = await sb.functions.invoke("article-art", { body: { prompt } });
      if (error) {
        let message = "";
        try {
          message = (await error.context.json()).error || "";
        } catch (_) {}
        throw new Error(message || "The art service didn't answer. Try again.");
      }
      const scenes = (data && data.scenes) || [];
      if (!scenes.length) throw new Error("That didn't come out right. Try again, or word it differently.");
      drawOptions(scenes);
    } catch (error) {
      setError("artError", plain(error));
    } finally {
      button.disabled = false;
      button.textContent = "Generate";
    }
  }

  function drawOptions(scenes) {
    const box = $("artOptions");
    box.replaceChildren();
    for (const option of scenes) {
      let canvas;
      try {
        canvas = window.NamiSceneArt.draw(option.scene, 516, 400);
      } catch (_) {
        continue;
      }
      const b = document.createElement("button");
      b.type = "button";
      const span = document.createElement("span");
      span.textContent = option.name + ". Use this";
      b.append(canvas, span);
      b.onclick = () => useScene(option, b);
      box.append(b);
    }
    box.hidden = !box.children.length;
  }

  async function useScene(option, button) {
    if (button.getAttribute("aria-busy") === "true") return;
    button.setAttribute("aria-busy", "true");
    setError("artError", "");
    try {
      toast("Saving the art…");
      const [W, H] = window.NamiSceneArt.FULL;
      const [w, h] = window.NamiSceneArt.THUMB;
      const full = await jpeg(window.NamiSceneArt.draw(option.scene, W, H), 0.82);
      const thumb = await jpeg(window.NamiSceneArt.draw(option.scene, w, h), 0.82);
      const name = (slugify(model.id || model.title) || "article").slice(0, 40) + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      for (const [path, blob] of [["art/" + name + ".jpg", full], ["art/" + name + "-thumb.jpg", thumb]]) {
        const { error } = await sb.storage
          .from("article-images")
          .upload(path, blob, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
        if (error) throw error;
      }
      madeArt = sb.storage.from("article-images").getPublicUrl("art/" + name + ".jpg").data.publicUrl;
      model.art = madeArt;
      drawScenes();
      changed();
      toast("Art added. Save to keep it.");
    } catch (error) {
      setError("artError", "The art didn't save. " + plain(error));
    } finally {
      button.removeAttribute("aria-busy");
    }
  }

  function jpeg(canvas, quality) {
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't prepare the picture."))), "image/jpeg", quality)
    );
  }

  $("artGenerate").onclick = generateArt;
  $("artPrompt").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      generateArt();
    }
  });

  // ---------- sections ----------

  function drawSections() {
    const box = $("sections");
    box.replaceChildren();
    model.sections.forEach((section, index) => {
      const wrap = document.createElement("div");
      wrap.className = "ed-section";

      const head = document.createElement("div");
      head.className = "ed-section-head";
      const heading = document.createElement("input");
      heading.className = "ed-input";
      heading.placeholder = "Section heading, e.g. Personal Allowance at a glance";
      heading.value = section.heading || "";
      heading.oninput = () => {
        section.heading = heading.value;
        changed();
      };
      head.append(heading);
      head.append(smallButton("↑", "Move up", index === 0, () => move(index, -1)));
      head.append(smallButton("↓", "Move down", index === model.sections.length - 1, () => move(index, 1)));
      head.append(smallButton("Remove", "Remove this section", model.sections.length === 1, async () => {
        if (await ask("Remove this section?", section.heading || "This section", "Remove")) {
          model.sections.splice(index, 1);
          drawSections();
          changed();
        }
      }));

      const text = document.createElement("textarea");
      text.className = "ed-textarea";
      text.placeholder = "Write here. Leave an empty line between paragraphs.";
      text.value = section.text || "";
      text.oninput = () => {
        section.text = text.value;
        changed();
      };

      const tools = document.createElement("div");
      tools.className = "ed-tools";
      const tool = (label, title, action) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.title = title;
        b.onclick = () => {
          action(text);
          section.text = text.value;
          changed();
        };
        tools.append(b);
      };
      tool("B", "Bold", (t) => wrapSelection(t, "**", "**", "bold words"));
      tool("I", "Italics", (t) => wrapSelection(t, "*", "*", "words"));
      tool("Sub-heading", "A smaller heading inside the section, e.g. 1. Detraining", (t) => prefixLines(t, "### ", "Sub-heading"));
      tool("• List", "Bullet points", (t) => prefixLines(t, "- ", "Point"));
      tool("1. List", "Numbered list", (t) => numberLines(t));
      tool("What to do", "A bullet with a bold lead-in, like Bevel's", (t) => insertBlock(t, "- **What to do:** ", "what to do"));
      tool("Link", "Link to a web page", (t) => linkDialog(t));
      tool("Link to article", "Link to another Nami article", (t) => readDialog(t));
      tool("Picture", "Add a picture", (t) => pictureUpload(t, section));

      wrap.append(head, tools, text);
      box.append(wrap);
    });
  }

  function smallButton(label, title, disabled, action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ed-btn small";
    b.textContent = label;
    b.title = title;
    b.disabled = disabled;
    b.onclick = action;
    return b;
  }

  function move(index, by) {
    const [section] = model.sections.splice(index, 1);
    model.sections.splice(index + by, 0, section);
    drawSections();
    changed();
  }

  $("addSection").onclick = () => {
    model.sections.push({ heading: "", text: "" });
    drawSections();
    changed();
    const all = $("sections").querySelectorAll(".ed-section input");
    all[all.length - 1].focus();
  };

  // A link typed straight after a word gets a space before it.
  function spaced(t, start, end, text) {
    const before = t.value.slice(0, start);
    return start === end && before && !/\s$/.test(before) ? " " + text : text;
  }

  function replaceRange(t, start, end, text, selectFrom, selectTo) {
    t.focus();
    t.setRangeText(text, start, end, "end");
    if (selectFrom !== undefined) t.setSelectionRange(start + selectFrom, start + selectTo);
  }

  function wrapSelection(t, before, after, placeholder) {
    const { selectionStart: s, selectionEnd: e } = t;
    const inner = t.value.slice(s, e) || placeholder;
    replaceRange(t, s, e, before + inner + after, before.length, before.length + inner.length);
  }

  // The current line(s), from the start of the first to the end of the last.
  function lineRange(t) {
    const v = t.value;
    const start = v.lastIndexOf("\n", t.selectionStart - 1) + 1;
    let end = v.indexOf("\n", t.selectionEnd);
    if (end === -1) end = v.length;
    return [start, end];
  }

  function prefixLines(t, prefix, placeholder) {
    const [start, end] = lineRange(t);
    const lines = t.value.slice(start, end).split("\n");
    const text = lines.map((l) => prefix + (l.replace(/^(#{1,6} |- |\* |\d+\. )/, "") || placeholder)).join("\n");
    replaceRange(t, start, end, text);
  }

  function numberLines(t) {
    const [start, end] = lineRange(t);
    const lines = t.value.slice(start, end).split("\n");
    const text = lines.map((l, i) => i + 1 + ". " + (l.replace(/^(#{1,6} |- |\* |\d+\. )/, "") || "Point")).join("\n");
    replaceRange(t, start, end, text);
  }

  // A new paragraph or block at the cursor, with blank lines around it.
  function insertBlock(t, text, selectWord) {
    const v = t.value;
    const at = t.selectionEnd;
    const before = v.slice(0, at);
    const lead = before.length === 0 ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const insert = lead + text + "\n\n";
    replaceRange(t, at, at, insert);
    if (selectWord) {
      const from = at + lead.length + text.length;
      t.setRangeText(selectWord, from, from, "select");
    }
  }

  function closeOn(dialog) {
    dialog.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => dialog.close()));
  }
  document.querySelectorAll("dialog").forEach(closeOn);

  function linkDialog(t) {
    const { selectionStart: s, selectionEnd: e } = t;
    $("linkText").value = t.value.slice(s, e);
    $("linkURL").value = "https://";
    $("dlgLink").showModal();
    $("linkInsert").onclick = () => {
      let url = $("linkURL").value.trim();
      if (!/^https?:\/\/\S+\.\S+/.test(url) && !/^mailto:/.test(url)) return toast("Enter a full web address, starting https://");
      const words = $("linkText").value.trim() || url;
      $("dlgLink").close();
      replaceRange(t, s, e, spaced(t, s, e, "[" + words + "](" + url + ")"));
      t.dispatchEvent(new Event("input"));
    };
  }

  function readDialog(t) {
    const { selectionStart: s, selectionEnd: e } = t;
    $("readText").value = t.value.slice(s, e);
    const list = $("readPick");
    list.replaceChildren();
    const others = articles.filter((a) => a.id !== originalId);
    if (!others.length) {
      const li = document.createElement("li");
      li.textContent = "No other articles yet.";
      list.append(li);
    }
    for (const a of others) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = a.title;
      const small = document.createElement("small");
      small.textContent = (a.status === "draft" ? "Draft, not on the site yet. " : "") + (a.listed === false ? "Explainer" : "Read");
      b.append(small);
      b.onclick = () => {
        const words = $("readText").value.trim() || a.title;
        $("dlgRead").close();
        replaceRange(t, s, e, spaced(t, s, e, "[" + words + "](" + readLink(a.id) + ")"));
        t.dispatchEvent(new Event("input"));
      };
      li.append(b);
      list.append(li);
    }
    $("dlgRead").showModal();
  }

  // ---------- pictures ----------

  function pictureUpload(t, section) {
    const input = $("picFile");
    input.value = "";
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      const at = t.selectionEnd;
      try {
        toast("Uploading the picture…");
        const blob = await shrink(file);
        const folder = slugify(model.id || model.title) || "article";
        const path = folder + "/" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".jpg";
        const { error } = await sb.storage
          .from("article-images")
          .upload(path, blob, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
        if (error) throw error;
        const { data } = sb.storage.from("article-images").getPublicUrl(path);
        const line = "![Describe the picture](" + data.publicUrl + ")";
        if (!t.isConnected || !model.sections.includes(section)) {
          // The sections were redrawn while it uploaded: add it to the end of
          // the same section's words rather than to a box no longer shown.
          if (model.sections.includes(section)) {
            section.text = String(section.text || "").replace(/\s+$/, "") + "\n\n" + line + "\n";
            drawSections();
          }
        } else {
          t.setSelectionRange(Math.min(at, t.value.length), Math.min(at, t.value.length));
          insertBlock(t, line, null);
          // Select the caption so it can be typed over straight away.
          const start = t.value.indexOf(line);
          if (start >= 0) t.setSelectionRange(start + 2, start + 2 + "Describe the picture".length);
          section.text = t.value;
        }
        changed();
        toast("Picture added. Type its caption over the selected words.");
      } catch (error) {
        setError("editError", "The picture didn't upload. " + plain(error));
      }
    };
    input.click();
  }

  // At most 1600 pixels wide, as a JPEG, so pictures stay light on phones.
  async function shrink(file) {
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) throw new Error("That file isn't a picture this browser can open. Try a JPEG or PNG.");
    const scale = Math.min(1, 1600 / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't prepare the picture."))), "image/jpeg", 0.86)
    );
  }

  // ---------- sources ----------

  function drawSources() {
    const box = $("sources");
    box.replaceChildren();
    (model.sources || []).forEach((source, index) => {
      const row = document.createElement("div");
      row.className = "ed-source";
      // The footnote number: [1] in the text points at the first source.
      const num = document.createElement("span");
      num.className = "ed-num";
      num.textContent = "[" + (index + 1) + "]";
      num.title = "Write [" + (index + 1) + "] after a fact in the text to footnote it to this source.";
      row.append(num);
      const name = document.createElement("input");
      name.className = "ed-input";
      name.placeholder = "Name, e.g. GOV.UK, Tax codes";
      name.value = source.name || "";
      name.oninput = () => {
        source.name = name.value;
        changed();
      };
      const url = document.createElement("input");
      url.className = "ed-input";
      url.placeholder = "https://www.gov.uk/tax-codes";
      url.value = source.url || "";
      url.oninput = () => {
        source.url = url.value.trim();
        changed();
      };
      row.append(name, url, smallButton("Remove", "Remove this source", false, () => {
        model.sources.splice(index, 1);
        drawSources();
        changed();
      }));
      box.append(row);
    });
  }

  $("addSource").onclick = () => {
    model.sources = model.sources || [];
    model.sources.push({ name: "", url: "" });
    drawSources();
    changed(false);
  };

  // ---------- simple fields ----------

  function bind(id, apply) {
    $(id).addEventListener("input", () => {
      apply($(id).value);
      changed();
    });
  }
  bind("fTitle", (v) => {
    const auto = !originalId && (!model.id || model.id === slugify(model.title));
    model.title = v;
    if (auto) {
      model.id = slugify(v);
      $("fId").value = model.id;
    }
  });
  bind("fDek", (v) => (model.dek = v));
  bind("fId", (v) => (model.id = v.trim()));
  bind("fChecked", (v) => (model.checked = v || null));
  bind("fReviewBy", (v) => (model.review_by = v || null));
  bind("fOrder", (v) => (model.sort_order = parseInt(v, 10) || 1000));
  bind("fAsk", (v) => (model.ask = v));
  bind("fRelated", (v) => (model.related = v.split(",").map((s) => s.trim()).filter(Boolean)));
  bind("fMinVersion", (v) => (model.min_app_version = v.trim() || null));
  $("fNumbers").onchange = () => {
    model.your_numbers = $("fNumbers").value;
    changed(false);
  };
  $("fListed").onchange = () => {
    model.listed = $("fListed").value === "true";
    $("appCard").hidden = !model.listed;
    changed();
  };
  $("fTopic").onchange = () => {
    model.topic = $("fTopic").value;
    drawScenes();
    changed();
  };

  let previewTimer = null;
  function changed(redraw = true) {
    dirty = true;
    if (redraw) {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(drawPreview, 200);
    }
  }

  // ---------- search and AI answers ----------

  // The checklist from assets/article-seo.js (the same rules the site's
  // page builder uses), and how the article would look as a Google result.
  function drawSeo() {
    const SEO = window.NamiArticleSEO;
    if (!SEO) return;
    const title = String(model.title || "").trim() || "Your title";
    const full = title + " | Nami Reads";
    const preview = $("seoPreview");
    preview.replaceChildren(
      Object.assign(document.createElement("div"), { className: "u", textContent: "namiarticles.meliolabs.io \u203a reads \u203a " + (model.id || "address") }),
      Object.assign(document.createElement("div"), { className: "t", textContent: full.length > 62 ? full.slice(0, 60) + "\u2026" : full }),
      Object.assign(document.createElement("div"), { className: "d", textContent: SEO.description(model) || "Write a subtitle: it becomes this description." })
    );
    const items = SEO.checks(model);
    const done = items.filter((c) => c.ok).length;
    $("seoScore").textContent = done === items.length ? "Ready for search: all " + items.length + " done" : done + " of " + items.length + " done";
    $("seoChecks").replaceChildren(
      ...items.map((c) => {
        const li = document.createElement("li");
        li.className = c.ok ? "ok" : "todo";
        li.append(c.label);
        if (c.tip) li.append(Object.assign(document.createElement("small"), { textContent: c.tip }));
        return li;
      })
    );
  }

  function drawPreview() {
    drawSeo();
    const box = $("preview");
    try {
      box.replaceChildren(window.NamiReads.articleNode(model, []));
    } catch (_) {
      /* a half-typed link is fine; the next keystroke redraws */
    }
  }

  $("togglePreview").onclick = () => {
    const split = $("split");
    split.classList.toggle("show-preview");
    $("togglePreview").textContent = split.classList.contains("show-preview") ? "Edit" : "Preview";
    window.scrollTo(0, 0);
  };

  window.addEventListener("beforeunload", (event) => {
    if (dirty) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  // ---------- saving ----------

  function problems(publishing) {
    const out = [];
    if (!String(model.title || "").trim()) out.push("Give it a title.");
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(model.id || "")) out.push("The address needs lower case words and hyphens only, e.g. personal-allowance.");
    if (["art", "editor", "img", "index", "write"].includes(model.id)) out.push("That address is used by the site itself. Pick another, e.g. " + model.id + "-guide.");
    if (publishing) {
      if (!model.sections.some((s) => String(s.text || "").trim())) out.push("Write at least one section before publishing.");
      if (model.sections.some((s) => String(s.text || "").includes("Describe the picture")))
        out.push("A picture still says “Describe the picture”. Type its caption first.");
    }
    for (const s of model.sources || []) {
      if ((s.name || s.url) && !/^https:\/\//.test(s.url || "")) out.push("Each source needs a web address starting https://");
    }
    if (model.checked && model.review_by && model.review_by < model.checked) out.push("The check-again date is before the checked date.");
    if (hasChartBlocks()) out.push("A chart block can't be drawn. Check it has a type (bars, columns, line or split), a title, a caption and 2 to 12 rows like Label | 1200.");
    return [...new Set(out)];
  }

  function row(status) {
    return {
      id: model.id,
      status,
      listed: model.listed !== false,
      title: String(model.title || "").trim(),
      dek: String(model.dek || "").trim(),
      topic: model.topic,
      art: model.art || null,
      sort_order: model.sort_order ?? 1000,
      shows_when: model.listed === false ? [] : model.shows_when || [],
      foot_of: model.listed === false ? [] : model.foot_of || [],
      your_numbers: model.listed === false ? "none" : model.your_numbers || "none",
      ask: model.listed === false ? "" : model.ask || "",
      related: model.related || [],
      sources: (model.sources || []).filter((s) => s.name && s.url),
      sections: model.sections
        .map((s) => ({ heading: String(s.heading || "").trim(), text: String(s.text || "").replace(/\s+$/, "") }))
        .filter((s) => s.heading || s.text),
      checked: model.checked || null,
      review_by: model.review_by || null,
      min_app_version: model.min_app_version || null,
    };
  }

  async function save(status, message) {
    if (busy) return;
    if (hasChartBlocks()) {
      busy = true;
      try {
        if (await drawCharts()) drawSections();
      } catch (error) {
        return setError("editError", "A chart didn't draw. " + plain(error));
      } finally {
        busy = false;
      }
    }
    const issues = problems(status === "published");
    if (issues.length) return setError("editError", issues.join(" "));
    setError("editError", "");
    busy = true;
    // Nothing can be typed while saving, so nothing typed is lost when the
    // saved article comes back.
    $("split").inert = true;
    for (const b of ["saveDraft", "publish", "unpublish"]) $(b).disabled = true;
    try {
      const values = row(status);
      // Only over the version this page opened: a save from another tab or
      // device in between is never overwritten without a word.
      const query = originalId
        ? sb.from("articles").update(values).eq("id", originalId).eq("updated_at", model.updated_at)
        : sb.from("articles").insert(values);
      const { data, error } = await query.select("*").maybeSingle();
      if (error) throw error;
      if (!data) {
        throw new Error(
          "This article was changed somewhere else (another tab or device) since you opened it. Copy anything you want to keep, then go back to All articles and open it again."
        );
      }
      originalId = data.id;
      model = data;
      if (!model.sections.length) model.sections = [{ heading: "", text: "" }];
      dirty = false;
      await loadList();
      drawForm();
      toast(message);
    } catch (error) {
      setError("editError", plain(error));
    } finally {
      busy = false;
      $("split").inert = false;
      for (const b of ["saveDraft", "publish", "unpublish"]) $(b).disabled = false;
    }
  }

  $("saveDraft").onclick = () => {
    const published = model.status === "published";
    save(published ? "published" : "draft", published ? "Saved. It's live on the site now." : "Draft saved");
  };
  $("publish").onclick = () => save("published", "Published. It's on the site now, and in the app within an hour.");
  $("unpublish").onclick = async () => {
    if (await ask("Unpublish this article?", "It comes off the site and out of the app. It stays here as a draft.", "Unpublish"))
      save("draft", "Unpublished. It's a draft again.");
  };

  $("deleteArticle").onclick = async () => {
    if (!(await ask("Delete this article?", "It comes off the site and out of the app. History keeps a copy.", "Delete"))) return;
    const { error } = await sb.from("articles").delete().eq("id", originalId);
    if (error) return setError("editError", plain(error));
    dirty = false;
    toast("Deleted");
    await loadList();
    history.replaceState(null, "", EDITOR_URL);
    show("viewHome");
  };

  // ---------- review: drafts from writers such as GrokBot ----------

  function drawReview() {
    const box = $("reviewBanner");
    const fromWriter = !!model.written_by && model.status !== "published";
    box.hidden = !fromWriter;
    $("sendBack").hidden = !(fromWriter && model.review_state === "waiting");
    if (!fromWriter) return;
    const who = writerName(model.written_by);
    $("reviewText").textContent =
      model.review_state === "waiting"
        ? who + " wrote this and sent it for review. Read it in the preview, change anything you like, then press Publish. Or send it back with a note."
        : model.review_state === "changes"
        ? "You sent this back to " + who + " with a note: “" + (model.review_note || "") + "” It comes back here when " + who + " sends it again."
        : who + " is still writing this. It hasn't been sent for review yet.";
    drawFactCheck();
  }

  // The writer's fact check: each line, with links to the sources it names.
  function drawFactCheck() {
    const facts = Array.isArray(model.fact_check) ? model.fact_check : [];
    const box = $("factCheck");
    box.hidden = !facts.length;
    if (!facts.length) return;
    $("factCheckSummary").textContent = "Fact check: " + facts.length + (facts.length === 1 ? " fact" : " facts") + " checked" + (model.checked ? " on " + model.checked : "");
    const list = $("factCheckList");
    list.replaceChildren();
    for (const f of facts) {
      const li = document.createElement("li");
      li.append(String(f.text || "").replace(/\s*(?<!!)\[\d{1,2}\](?!\()/g, ""));
      for (const n of f.refs || []) {
        const src = (model.sources || [])[n - 1];
        const a = document.createElement("a");
        a.className = "ed-fact-src";
        a.textContent = "[" + n + "] " + (src ? src.name : "missing source");
        if (src && /^https:\/\//.test(src.url || "")) {
          a.href = src.url;
          a.target = "_blank";
          a.rel = "noopener";
        }
        li.append(a);
      }
      if (f.worked && !(f.refs || []).length && !/worked out/i.test(String(f.text || ""))) {
        const w = document.createElement("span");
        w.className = "ed-fact-worked";
        w.textContent = "worked out";
        li.append(w);
      }
      list.append(li);
    }
  }

  $("sendBack").onclick = () => {
    if (dirty) return setError("editError", "Save your changes first, then send it back.");
    $("sendBackNote").value = "";
    $("dlgSendBack").showModal();
    $("sendBackNote").focus();
  };

  $("sendBackGo").onclick = async () => {
    const note = $("sendBackNote").value.replace(/\s+$/, "").trim();
    if (!note) return toast("Write a short note on what to change.");
    const { data, error } = await sb
      .from("articles")
      .update({ review_state: "changes", review_note: note.slice(0, 2000) })
      .eq("id", originalId)
      .eq("updated_at", model.updated_at)
      .select("*")
      .maybeSingle();
    if (error || !data) {
      $("dlgSendBack").close();
      return setError("editError", error ? plain(error) : "This article changed since you opened it. Go back to All articles and open it again.");
    }
    model = data;
    $("dlgSendBack").close();
    await loadList();
    drawForm();
    toast("Sent back. " + writerName(model.written_by) + " sees your note next time.");
  };

  // ---------- charts: ```chart blocks become pictures ----------

  function hasChartBlocks() {
    return (model.sections || []).some((s) => /```chart/.test(String(s.text || "")));
  }

  // Draws every readable ```chart block, uploads it and swaps it for its
  // picture. True when anything changed.
  let chartsRun = null;
  function drawCharts() {
    // One run at a time: opening and saving can both ask.
    if (!chartsRun) chartsRun = drawChartsNow().finally(() => (chartsRun = null));
    return chartsRun;
  }

  async function drawChartsNow() {
    const target = model;
    let changedAny = false;
    for (const section of target.sections) {
      const found = window.NamiCharts.blocks(section.text);
      for (const { whole, chart } of found) {
        if (!chart) continue;
        const canvas = await window.NamiCharts.draw(chart);
        const blob = await jpeg(canvas, 0.9);
        const path = "charts/" + (slugify(model.id || model.title) || "article").slice(0, 40) + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + ".jpg";
        const { error } = await sb.storage
          .from("article-images")
          .upload(path, blob, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
        if (error) throw error;
        const url = sb.storage.from("article-images").getPublicUrl(path).data.publicUrl;
        if (model !== target) return false; // another article was opened meanwhile
        section.text = section.text.replace(whole, window.NamiCharts.pictureLine(chart, url));
        changedAny = true;
      }
    }
    return changedAny;
  }

  // ---------- the Topics screen ----------

  const h = (tag, attrs, kids) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
    for (const kid of [].concat(kids || [])) if (kid) node.append(kid);
    return node;
  };

  const articlesIn = (id) => articles.filter((a) => a.topic === id).length;
  const articleWord = (n) => n + (n === 1 ? " article" : " articles");

  // A topic's key from its name: lower case words joined by underscores,
  // within 30 letters, starting with a letter, and not one already used.
  function topicKey(name) {
    let base = String(name || "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (!base) return "";
    if (!/^[a-z]/.test(base)) base = "topic_" + base;
    const fit = (text) => text.slice(0, 30).replace(/_+$/g, "");
    const taken = new Set(topicRows.map((t) => t.id));
    let key = fit(base);
    for (let n = 2; taken.has(key); n++) key = fit(base.slice(0, 30 - String("_" + n).length)) + "_" + n;
    return key;
  }

  function topicsMessage(kind, text) {
    setError("topicsError", kind === "error" ? text : "");
    $("topicsOk").textContent = kind === "ok" ? text : "";
    $("topicsOk").hidden = kind !== "ok";
    if (!topicsLive) {
      setError("topicsError", "Topics can't be changed yet: the topics list isn't set up on the server. The ones below are the standard six.");
    }
  }

  // A topic's picture on its colour: its own drawing when it has one that
  // passes the app's check, else the built-in doodle.
  function coverBox(doodle, tint, art) {
    const box = h("div", { class: "cover tint-" + tint });
    box.innerHTML = window.NamiReads.topicSVG({ doodle, doodle_art: drawingOk(art) ? art : null });
    return box;
  }

  const DoodleJSON = () => window.NamiDoodleJSON;
  const drawingOk = (art) => !!(art && typeof art === "object" && DoodleJSON() && DoodleJSON().validate(art).ok);

  // ---------- a topic's own drawing ----------

  // One drawing as readers see it, in one colour scheme: the topic chip
  // (36 by 24, cropped to the drawing), the group head beside the topic's
  // name (48 by 32) and the cover on the topic's colour (all 160 by 110).
  function drawingScheme(art, tint, title, scheme) {
    const J = DoodleJSON();
    const f = J.focusOf(art);
    const crop = [f.x, f.y, f.width, f.height];
    const small = (w, hgt) => {
      const holder = h("span", { class: "ed-art-small", style: "width:" + w + "px;height:" + hgt + "px" });
      holder.innerHTML = J.toSVG(art, { viewBox: crop });
      return holder;
    };
    const cover = h("div", { class: "ed-art-cover cover tint-" + tint });
    cover.innerHTML = J.toSVG(art);
    const name = title || "Topic";
    return h("div", { class: "ed-art-scheme ed-scheme-" + scheme }, [
      h("span", { class: "ed-art-scheme-label", text: scheme === "dark" ? "Dark" : "Light" }),
      h("span", { class: "ed-art-chip" }, [small(36, 24), h("span", { text: name })]),
      h("span", { class: "ed-art-head" }, [small(48, 32), h("span", { text: name })]),
      cover,
    ]);
  }

  function drawingPreview(art, tint, title) {
    return h("div", { class: "ed-art-preview" }, [drawingScheme(art, tint, title, "light"), drawingScheme(art, tint, title, "dark")]);
  }

  async function requestDoodles(prompt) {
    const { data, error } = await sb.functions.invoke("topic-doodle", { body: { prompt } });
    if (error) {
      let message = "";
      try {
        message = (await error.context.json()).error || "";
      } catch (_) {}
      throw new Error(message || "The drawing service didn't answer. Try again.");
    }
    const J = DoodleJSON();
    const options = [];
    for (const option of (data && data.doodles) || []) {
      const read = J.fromSVG(option && option.svg_body, { fit: [160, 110] });
      if (read.ok) options.push({ name: String(option.name || "").slice(0, 40), drawing: read.drawing });
    }
    if (!options.length) throw new Error("That didn't come out right. Try again, or word it differently.");
    return options;
  }

  function drawTopics(openId) {
    const list = $("topicList");
    list.replaceChildren();
    topicRows.forEach((t, index) => {
      const count = articlesIn(t.id);
      const up = h("button", { class: "ed-btn ed-icon", type: "button", "aria-label": "Move " + t.title + " up", text: "↑" });
      const down = h("button", { class: "ed-btn ed-icon", type: "button", "aria-label": "Move " + t.title + " down", text: "↓" });
      const edit = h("button", { class: "ed-btn small", type: "button", text: "Edit", "aria-expanded": String(openId === t.id) });
      up.disabled = index === 0 || !topicsLive;
      down.disabled = index === topicRows.length - 1 || !topicsLive;
      edit.disabled = !topicsLive;
      up.onclick = () => moveTopic(index, -1);
      down.onclick = () => moveTopic(index, 1);
      const li = h("li");
      li.append(
        h("div", { class: "ed-topic-row" }, [
          coverBox(t.doodle, t.tint, t.doodle_art),
          h("div", { class: "ed-topic-name" }, [
            h("strong", { text: t.title }),
            h("small", { text: articleWord(count) + (drawingOk(t.doodle_art) ? " · Own drawing" : "") }),
          ]),
          h("div", { class: "ed-topic-actions" }, [up, down, edit]),
        ])
      );
      const holder = h("div");
      li.append(holder);
      edit.onclick = () => {
        if (holder.firstChild) return holder.replaceChildren();
        holder.replaceChildren(topicForm(t, holder));
        holder.querySelector("input").focus();
      };
      list.append(li);
      if (openId === t.id) edit.click();
    });
  }

  // One form for a new topic and for editing one. t is the row (or a blank).
  function topicForm(row, holder) {
    const isNew = !row;
    const builtIn = !isNew && BUILT_IN.includes(row.id);
    const st = isNew
      ? { title: "", doodle: "coverSave", tint: "teal", legacy: "saving", art: null }
      : { title: row.title, doodle: row.doodle, tint: row.tint, legacy: row.legacy_topic || "saving", art: drawingOk(row.doodle_art) ? row.doodle_art : null };
    const artBefore = st.art;
    const box = h("div", { class: isNew ? "" : "ed-topic-edit" });
    const message = h("div", { hidden: "" });
    const showMessage = (kind, text) => {
      message.className = kind === "ok" ? "ed-ok" : "ed-error";
      message.textContent = text;
      message.hidden = !text;
    };

    const name = h("input", { class: "ed-input", maxlength: "24", placeholder: "Credit", autocomplete: "off", value: st.title });
    const keyLine = h("small");
    const nameField = h("label", { class: "ed-field" }, [h("span", { text: "Name" }), name]);
    const drawKey = () => {
      keyLine.replaceChildren();
      if (isNew) {
        const key = topicKey(name.value);
        keyLine.append(key ? "Its key will be " : "The key is made from the name. ", key ? h("span", { class: "ed-key", text: key }) : "", key ? ". It can't change later." : "");
      } else {
        keyLine.append("Key ", h("span", { class: "ed-key", text: row.id }), ". The key stays the same when you rename.");
      }
    };
    nameField.append(keyLine);
    name.oninput = () => {
      st.title = name.value;
      drawKey();
      redrawPreviews();
    };
    drawKey();
    box.append(nameField);

    // doodles
    const doodleGrid = h("div", { class: "ed-doodles", role: "group", "aria-label": "Doodle" });
    const swatches = h("div", { class: "ed-swatches", role: "group", "aria-label": "Colour" });
    const drawDoodles = () => {
      doodleGrid.replaceChildren();
      for (const [key, label] of window.NAMI_DOODLES.list) {
        const b = h("button", { class: "ed-doodle", type: "button", "aria-pressed": String(st.doodle === key) }, [coverBox(key, st.tint), h("span", { text: label })]);
        b.onclick = () => {
          st.doodle = key;
          drawDoodles();
        };
        doodleGrid.append(b);
      }
      redrawPreviews();
    };

    // The topic's own drawing: drawn from a few words, or pasted as SVG.
    const ownBox = h("div", { class: "ed-art-own" });
    const doodleHint = h("small");
    const drawn = h("div", { class: "ed-art-draw" });
    let options = []; // the last three drawn, or the pasted one
    let pasted = null;
    const optionsBox = h("div", { class: "ed-art-options", "aria-live": "polite" });
    const pastedBox = h("div", { class: "ed-art-options" });

    const optionCard = (option, n) => {
      const picked = st.art === option.drawing;
      const use = h("button", { class: "ed-btn small" + (picked ? " primary" : ""), type: "button", "aria-pressed": String(picked), text: picked ? "Picked" : "Use this drawing" });
      use.onclick = () => {
        st.art = option.drawing;
        drawOwn();
        redrawPreviews();
        showMessage("ok", "Picked. Save changes to put it on the topic.");
      };
      return h("div", { class: "ed-art-option" + (picked ? " picked" : "") }, [
        h("div", { class: "ed-art-option-head" }, [h("strong", { text: option.name || "Option " + n }), use]),
        drawingPreview(option.drawing, st.tint, st.title.trim()),
      ]);
    };

    function redrawPreviews() {
      optionsBox.replaceChildren(...options.map((o, i) => optionCard(o, i + 1)));
      pastedBox.replaceChildren(...(pasted ? [optionCard(pasted, 1)] : []));
      drawOwn();
    }

    function drawOwn() {
      ownBox.replaceChildren();
      doodleHint.className = st.art ? "ed-art-backup" : "ed-art-hint";
      if (!st.art) {
        doodleHint.replaceChildren("The drawing on this topic's cards and article headers.");
        return;
      }
      doodleHint.replaceChildren(
        h("strong", { text: "Built-in backup. " }),
        "Nami 2.3.2 and the next update show this built-in doodle instead; later versions show your drawing."
      );
      const remove = h("button", { class: "ed-btn small", type: "button", text: "Remove drawing" });
      remove.onclick = () => {
        st.art = null;
        redrawPreviews();
        showMessage("ok", st.art === artBefore ? "" : "Drawing removed. Save changes to go back to the built-in doodle.");
      };
      ownBox.append(
        h("div", { class: "ed-art-own-head" }, [
          h("span", { text: "Your drawing" }),
          h("small", { text: st.art === artBefore ? "On the topic now." : "Not saved yet." }),
          h("span", { class: "ed-spacer" }),
          remove,
        ]),
        drawingPreview(st.art, st.tint, st.title.trim())
      );
    }

    if (drawingsLive) {
      const brief = h("input", {
        class: "ed-input",
        maxlength: "200",
        autocomplete: "off",
        placeholder: "Describe it in a few words, for example a credit card with a padlock",
        "aria-label": "Describe the doodle",
      });
      const draw = h("button", { class: "ed-btn primary", type: "button", text: "Draw" });
      const status = h("p", { class: "ed-hint ed-art-status", hidden: "" });
      const drawError = h("div", { class: "ed-error", hidden: "" });
      const run = async () => {
        const prompt = brief.value.replace(/\s+/g, " ").trim();
        drawError.hidden = true;
        if (!prompt) {
          drawError.textContent = "Describe the doodle in a few words.";
          drawError.hidden = false;
          return;
        }
        if (draw.disabled) return;
        draw.disabled = true;
        draw.textContent = "Drawing…";
        status.textContent = "Drawing three options. This can take up to a minute.";
        status.hidden = false;
        optionsBox.replaceChildren(...[1, 2, 3].map(() => h("div", { class: "ed-art-option ed-art-waiting" })));
        try {
          options = await requestDoodles(prompt);
          status.textContent = "Pick one, or draw again for three more.";
        } catch (error) {
          options = [];
          status.hidden = true;
          drawError.textContent = plain(error);
          drawError.hidden = false;
        } finally {
          draw.disabled = false;
          draw.textContent = "Draw";
          redrawPreviews();
        }
      };
      draw.onclick = run;
      brief.onkeydown = (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          run();
        }
      };

      // Paste SVG (advanced): the same conversion as the drawn options.
      const svgText = h("textarea", { class: "ed-input ed-art-svg", rows: "5", spellcheck: "false", placeholder: '<svg viewBox="0 0 160 110">…</svg>', "aria-label": "SVG" });
      const check = h("button", { class: "ed-btn", type: "button", text: "Preview" });
      const pasteError = h("div", { class: "ed-error", hidden: "" });
      check.onclick = () => {
        pasteError.hidden = true;
        const read = DoodleJSON().fromSVG(svgText.value, { fit: [160, 110] });
        if (!read.ok) {
          pasted = null;
          pasteError.textContent = read.error;
          pasteError.hidden = false;
        } else {
          pasted = { name: "Pasted drawing", drawing: read.drawing };
        }
        redrawPreviews();
      };
      const paste = h("details", { class: "ed-art-paste" }, [
        h("summary", { text: "Paste SVG (advanced)" }),
        h("p", { class: "ed-hint", text: "A 160 by 110 SVG made of paths and simple shapes (rectangles, circles, lines, polygons). Fills take the nearest Nami colour; strokes become ink lines. Other sizes are scaled to fit." }),
        svgText,
        h("div", { class: "ed-form-actions" }, [check]),
        pasteError,
        pastedBox,
      ]);

      drawn.append(
        h("span", { class: "ed-art-title", text: "Draw a new doodle" }),
        h("div", { class: "ed-art-row" }, [brief, draw]),
        status,
        drawError,
        optionsBox,
        paste
      );
    } else {
      drawn.append(h("p", { class: "ed-hint", text: "Drawing a new doodle needs the server's latest update. Until then, pick a built-in one." }));
    }
    const drawSwatches = () => {
      swatches.replaceChildren();
      for (const [key, label] of window.NamiReads.TINTS) {
        const b = h("button", { class: "ed-swatch tint-" + key, type: "button", "aria-pressed": String(st.tint === key), "aria-label": label }, [h("i"), h("span", { text: label })]);
        b.onclick = () => {
          st.tint = key;
          drawSwatches();
          drawDoodles();
        };
        swatches.append(b);
      }
    };
    drawDoodles();
    drawSwatches();
    box.append(
      h("div", { class: "ed-field" }, [h("span", { text: "Doodle" }), ownBox, doodleHint, doodleGrid, drawn]),
      h("div", { class: "ed-field" }, [h("span", { text: "Colour" }), swatches])
    );

    // older apps
    let legacy = null;
    if (!builtIn) {
      legacy = h("select", { class: "ed-select" }, OLD_TOPICS.map(([v, l]) => h("option", { value: v, text: l })));
      legacy.value = st.legacy;
      legacy.onchange = () => (st.legacy = legacy.value);
      box.append(
        h("label", { class: "ed-field" }, [
          h("span", { text: "On older versions of the app, show under" }),
          legacy,
          h("small", { text: "Nami 2.3.2 and earlier only know Pay & tax, Spending, Borrowing and Saving, so they show this topic's articles there." }),
        ])
      );
    }

    const save = h("button", { class: "ed-btn primary", type: "button", text: isNew ? "Add topic" : "Save changes" });
    const cancel = h("button", { class: "ed-btn", type: "button", text: isNew ? "Cancel" : "Close" });
    const actions = h("div", { class: "ed-form-actions" }, [save, cancel]);
    let remove = null;
    if (!isNew && !builtIn) {
      remove = h("button", { class: "ed-btn danger", type: "button", text: "Delete topic" });
      actions.append(h("span", { class: "ed-spacer" }), remove);
    }
    box.append(message, actions);
    if (!isNew && builtIn) box.append(h("p", { class: "ed-hint", style: "margin:10px 0 0", text: "This is one of the four topics every version of the app knows, so it can be renamed and redrawn but not deleted." }));
    if (remove) box.append(h("p", { class: "ed-hint", style: "margin:10px 0 0", text: "A topic can only be deleted once no article uses it." }));

    const busyOn = (on) => [save, cancel, remove].forEach((b) => b && (b.disabled = on));
    cancel.onclick = () => {
      if (isNew) $("newTopicCard").hidden = true;
      else holder.replaceChildren();
    };

    save.onclick = async () => {
      const title = st.title.trim();
      if (!title) return showMessage("error", "Give the topic a name.");
      if (title.length > 24) return showMessage("error", "Keep the name to 24 letters or fewer.");
      showMessage("", "");
      busyOn(true);
      save.textContent = "Saving…";
      try {
        if (isNew) {
          const key = topicKey(title);
          if (!key) return showMessage("error", "Use some letters or numbers in the name.");
          const sort = topicRows.reduce((m, t) => Math.max(m, t.sort_order), 0) + 10;
          const fresh = { id: key, title, sort_order: sort, doodle: st.doodle, tint: st.tint, symbol: "book", legacy_topic: st.legacy };
          if (st.art) fresh.doodle_art = st.art;
          const { error } = await sb.from("read_topics").insert(fresh);
          if (error) return showMessage("error", topicError(error));
          topicRows.push(fresh);
          afterTopicsChange();
          $("newTopicCard").hidden = true;
          topicsMessage("ok", title + " is added. It shows once an article uses it.");
          drawTopics();
        } else {
          const patch = { title, doodle: st.doodle, tint: st.tint };
          if (!builtIn) patch.legacy_topic = st.legacy;
          // Only when it changed, so a topic saves before doodle_art exists.
          if (st.art !== artBefore) patch.doodle_art = st.art;
          const { error } = await sb.from("read_topics").update(patch).eq("id", row.id);
          if (error) return showMessage("error", topicError(error));
          Object.assign(row, patch);
          afterTopicsChange();
          topicsMessage("ok", "Saved " + title + ".");
          drawTopics(row.id);
        }
      } finally {
        if (save.isConnected) {
          busyOn(false);
          save.textContent = isNew ? "Add topic" : "Save changes";
        }
      }
    };

    if (remove) {
      remove.onclick = async () => {
        const count = articlesIn(row.id);
        if (count > 0) return showMessage("error", "Move its " + articleWord(count) + " to another topic first.");
        if (!(await ask("Delete " + row.title + "?", "The topic goes from the site and the app. No article is using it.", "Delete"))) return;
        busyOn(true);
        remove.textContent = "Deleting…";
        const { error } = await sb.from("read_topics").delete().eq("id", row.id);
        if (error) {
          busyOn(false);
          remove.textContent = "Delete topic";
          return showMessage("error", error.code === "23503" ? "Move its " + articleWord(articlesIn(row.id)) + " to another topic first." : topicError(error));
        }
        topicRows = topicRows.filter((t) => t.id !== row.id);
        afterTopicsChange();
        topicsMessage("ok", "Deleted " + row.title + ".");
        drawTopics();
      };
    }
    return box;
  }

  function topicError(error) {
    if (error.code === "23505") return "There's already a topic with that key. Try a different name.";
    if (error.code === "23514") return /doodle_art/.test(error.message || "") ? "That drawing is too big to save. Try a simpler one." : "Something in the form isn't allowed. Check the name and the older-apps choice.";
    if (error.code === "PGRST204" && /doodle_art/.test(error.message || "")) return "Drawings can't be saved until the server has its latest update.";
    if (error.code === "23503") return "Move its articles to another topic first.";
    return plain(error);
  }

  // The article form and the list use the new names and order.
  function afterTopicsChange() {
    window.NamiReads.setTopics(topicRows);
  }

  // Reorder: swap, number every topic 10, 20, 30 and save them in one go.
  async function moveTopic(index, by) {
    const other = index + by;
    if (other < 0 || other >= topicRows.length) return;
    const before = topicRows.map((t) => ({ ...t }));
    const next = topicRows.map((t) => ({ ...t }));
    [next[index], next[other]] = [next[other], next[index]];
    next.forEach((t, i) => (t.sort_order = (i + 1) * 10));
    $("topicList").querySelectorAll("button").forEach((b) => (b.disabled = true));
    topicsMessage("", "");
    const { error } = await sb.from("read_topics").upsert(
      next.map((t) => ({ id: t.id, title: t.title, sort_order: t.sort_order, doodle: t.doodle, tint: t.tint, symbol: t.symbol || "book", legacy_topic: t.legacy_topic || null })),
      { onConflict: "id" }
    );
    if (error) {
      topicRows = before;
      topicsMessage("error", "Couldn't save the new order. " + topicError(error));
    } else {
      topicRows = next;
      afterTopicsChange();
      topicsMessage("ok", "Order saved.");
    }
    drawTopics();
  }

  $("openTopics").onclick = async () => {
    await loadTopics();
    topicsMessage("", "");
    $("newTopicCard").hidden = true;
    $("addTopicOpen").disabled = !topicsLive;
    drawTopics();
    show("viewTopics");
  };
  $("topicsBack").onclick = () => {
    drawList();
    show("viewHome");
  };
  $("addTopicOpen").onclick = () => {
    const holder = $("newTopicForm");
    holder.replaceChildren(topicForm(null, holder));
    $("newTopicCard").hidden = false;
    topicsMessage("", "");
    holder.querySelector("input").focus();
    $("newTopicCard").scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // ---------- writers ----------

  $("openWriters").onclick = async () => {
    await loadWriters();
    drawWriters();
    drawNotes();
    $("newKeyCard").hidden = true;
    show("viewWriters");
  };
  $("writersBack").onclick = async () => {
    await loadList();
    show("viewHome");
  };

  function when(iso) {
    return iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "never";
  }

  function drawWriters() {
    const list = $("writerList");
    list.replaceChildren();
    if (!writers.length) {
      const li = document.createElement("li");
      li.style.cssText = "padding:12px;color:var(--ink-soft)";
      li.textContent = "No writers yet.";
      list.append(li);
      return;
    }
    for (const w of writers) {
      const li = document.createElement("li");
      li.style.cssText = "display:flex;gap:12px;align-items:center;padding:12px 6px;flex-wrap:wrap";
      const text = document.createElement("div");
      text.style.flex = "1 1 220px";
      const t = document.createElement("div");
      t.className = "t";
      t.style.fontWeight = "600";
      t.textContent = w.name;
      const m = document.createElement("div");
      m.className = "ed-hint";
      m.style.margin = "2px 0 0";
      const drafts = articles.filter((a) => a.written_by === w.id).length;
      m.textContent =
        "Key ending " + w.key_hint + " · added " + when(w.created_at) + " · last used " + when(w.last_used_at) +
        " · " + drafts + (drafts === 1 ? " article" : " articles") + (w.turned_off_at ? " · turned off " + when(w.turned_off_at) : "");
      text.append(t, m);
      li.append(text);
      if (!w.turned_off_at) {
        const off = document.createElement("button");
        off.className = "ed-btn small danger";
        off.textContent = "Turn off";
        off.onclick = async () => {
          if (!(await ask("Turn off " + w.name + "?", "Its key stops working at once. Its drafts stay here. You can add it again with a new key.", "Turn off"))) return;
          try {
            await writerCall({ action: "turn_off_writer", id: w.id });
            await loadWriters();
            drawWriters();
            toast(w.name + " is turned off");
          } catch (error) {
            setError("writersError", plain(error));
          }
        };
        li.append(off);
      }
      list.append(li);
    }
  }

  function drawNotes() {
    const row = (note, actions) => {
      const li = document.createElement("li");
      li.style.cssText = "display:flex;gap:10px;align-items:flex-start;padding:10px 4px;flex-wrap:wrap";
      const text = document.createElement("div");
      text.style.flex = "1 1 260px";
      const t = document.createElement("div");
      t.style.fontWeight = "600";
      t.textContent = note.title;
      const d = document.createElement("div");
      d.className = "ed-hint";
      d.style.margin = "2px 0 4px";
      d.textContent = (note.detail ? note.detail + " " : "") + "From " + writerName(note.writer_id) + ", " + when(note.created_at) + ".";
      text.append(t, d);
      for (const src of note.sources || []) {
        const a = document.createElement("a");
        a.href = src.url;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = src.name;
        a.style.cssText = "font-size:0.82rem;margin-right:10px";
        text.append(a);
      }
      li.append(text, ...actions);
      return li;
    };
    const decide = (note, status, label, cls, done) => {
      const b = document.createElement("button");
      b.className = "ed-btn small " + (cls || "");
      b.textContent = label;
      b.onclick = async () => {
        b.disabled = true;
        const { error } = await sb.from("article_writer_notes").update({ status, decided_at: new Date().toISOString() }).eq("id", note.id);
        if (error) {
          b.disabled = false;
          return setError("writersError", plain(error));
        }
        await loadWriters();
        drawNotes();
        toast(done);
      };
      return b;
    };
    const empty = (text) => {
      const li = document.createElement("li");
      li.style.cssText = "padding:10px 4px;color:var(--ink-soft)";
      li.textContent = text;
      return li;
    };
    const practice = notes.filter((n) => n.kind === "practice");
    const ideas = notes.filter((n) => n.kind === "idea");
    $("practiceList").replaceChildren(
      ...(practice.length
        ? practice.map((n) => row(n, [decide(n, "approved", "Add to the guide", "primary", "Added to the writer's guide"), decide(n, "dismissed", "Dismiss", "", "Dismissed")]))
        : [empty("Nothing to check.")])
    );
    $("ideaList").replaceChildren(
      ...(ideas.length ? ideas.map((n) => row(n, [decide(n, "dropped", "Drop", "", "Dropped")])) : [empty("No ideas yet.")])
    );
  }

  async function writerCall(body) {
    const { data, error } = await sb.functions.invoke("article-writer", { body });
    if (error) {
      let message = "";
      try {
        message = (await error.context.json()).error || "";
      } catch (_) {}
      throw new Error(message || "That didn't work. Try again.");
    }
    return data;
  }

  let newKey = "";

  $("addWriter").onclick = async () => {
    const name = $("writerName").value.replace(/\s+/g, " ").trim();
    setError("writersError", "");
    if (!name) return setError("writersError", "Give the writer a name, like GrokBot.");
    $("addWriter").disabled = true;
    try {
      const data = await writerCall({ action: "create_writer", name });
      newKey = data.key;
      $("newKeyName").textContent = data.writer.name;
      $("newKey").textContent = newKey;
      $("newKeyCard").hidden = false;
      $("writerName").value = "";
      await loadWriters();
      drawWriters();
      $("newKeyCard").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      setError("writersError", plain(error));
    } finally {
      $("addWriter").disabled = false;
    }
  };

  async function copy(text, done) {
    try {
      await navigator.clipboard.writeText(text);
      toast(done);
    } catch (_) {
      toast("Select the text and copy it");
    }
  }

  $("copyKey").onclick = () => copy(newKey, "Key copied");
  $("copySetup").onclick = () => copy(setupPrompt(newKey), "Setup copied. Paste it into GrokBot.");
  $("hideKey").onclick = () => {
    newKey = "";
    $("newKey").textContent = "";
    $("newKeyCard").hidden = true;
  };

  // What to paste into GrokBot (or any writer) once: the weekly job, with
  // its key. The house rules themselves live on the desk, so they stay
  // current without pasting this again.
  function setupPrompt(key) {
    return [
      "You are Nami's article writer. You write one new Nami Article a week: a short, plain, useful explainer that builds everyday money know-how for ordinary people in the UK (pay and tax, spending and budgeting, borrowing, saving, and the basics of investing and pensions, as education, never advice). Each one is written so it ranks in Google and gets quoted by AI assistants like ChatGPT, Perplexity, Google's AI Overviews and Claude. N reviews every article before it goes live.",
      "",
      "Everything happens on the Writer's desk: " + SITE + "/reads/write/",
      "Your writer key: " + key,
      "Keep the key private. Never post it, share it or put it in a link. If the desk says the key doesn't work, stop and tell N.",
      "",
      "Set up three tasks:",
      "",
      "TASK 1, every day at 8am UK time: scan the news (about 10 minutes)",
      "- Look at UK money news and updates from the last day: GOV.UK and HMRC announcements, the Bank of England, Ofgem, the FCA, the ONS and MoneyHelper, plus what people are asking about money in the news, on X and in forums.",
      "- Open the desk and read Topic ideas and the list of articles we already have.",
      "- Add up to 3 new ideas that would make a good article: the question readers are asking, why it matters now, and the links you found. Skip anything we already cover or already have as an idea. Drop ideas that have gone stale.",
      "- If nothing new is worth adding, add nothing.",
      "",
      "TASK 2, every Friday at 8am UK time: search and AI answer practice",
      "- Check current guidance on ranking in Google and being quoted by AI assistants (Google Search Central, Bing Webmaster guidelines and well known search publications).",
      "- Compare it with the Writer's guide on the desk. If a practice would clearly improve our articles and isn't in the guide, add it under Suggest a rule change, with its source, and tell N you suggested it. At most 2 a week. Only follow it once N has approved it and it shows in the guide.",
      "",
      "TASK 3, every Monday at 9am UK time: write the week's article",
      "1. Open the desk. Read the whole Writer's guide (including Latest practice at the end), any notes from N on your last draft, the topic ideas and the articles we already have. If N sent a draft back, fix that one first (keep the same Title so it updates the same draft).",
      "2. Pick the strongest topic idea, mixing subjects over the weeks.",
      "3. Write it in the Nami article format from the guide: 400 to 700 words, 5 to 8 sections, at least two headings that are real questions with the plain answer first in 60 words or fewer, a worked example in pounds, one to three charts as ```chart blocks, a footnote like [1] after each fact, two to five sources, and one to three Related articles. Same voice as the existing articles: British English, plain and warm, no em dashes, no exclamation marks, never \"unlimited\", no advice to buy anything, and never say Nami connects to banks.",
      "4. Fact check it: open every source and confirm every figure, date and rule on the source page itself for the current tax year (not from memory or another AI). Add the \"## Fact check\" section the guide describes, and set Checked: to today. If you can't confirm something, take it out.",
      "5. Paste it into the desk and press Check. Fix everything it lists and check again until it says Ready to send.",
      "6. Pick header art: describe a calm landscape that fits the topic, press Generate and pick a scene.",
      "7. Choose which topic idea it answers, press Send to N for review, then send N the message the desk shows, with the review link.",
      "",
      "Never publish anything yourself, and never post an article anywhere before N has published it. Once it's live, you can draft social posts that link to it, for N's approval as usual.",
    ].join("\n");
  }

  // ---------- history ----------

  $("showHistory").onclick = async () => {
    const list = $("historyList");
    list.replaceChildren();
    const { data, error } = await sb
      .from("article_revisions")
      .select("revision_id,action,saved_at,snapshot")
      .eq("article_id", originalId)
      .order("saved_at", { ascending: false })
      .limit(50);
    if (error) return setError("editError", plain(error));
    for (const r of data || []) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      const when = new Date(r.saved_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      b.textContent = when + ", " + (r.snapshot.status === "published" ? "published" : "draft");
      const small = document.createElement("small");
      small.textContent = r.snapshot.title + (r.action === "insert" ? " (first save)" : "");
      b.append(small);
      b.onclick = () => {
        const keep = { id: model.id, published_at: model.published_at, status: model.status, updated_at: model.updated_at };
        model = Object.assign({}, r.snapshot, keep);
        if (!Array.isArray(model.sections) || !model.sections.length) model.sections = [{ heading: "", text: "" }];
        $("dlgHistory").close();
        drawForm();
        dirty = true;
        toast("That version is in the editor. Save to keep it.");
      };
      li.append(b);
      list.append(li);
    }
    $("dlgHistory").showModal();
  };

  // ---------- confirm ----------

  function ask(title, text, action) {
    return new Promise((resolve) => {
      const dialog = $("dlgConfirm");
      $("confirmTitle").textContent = title;
      $("confirmText").textContent = text;
      $("confirmGo").textContent = action;
      let answered = false;
      $("confirmGo").onclick = () => {
        answered = true;
        dialog.close();
        resolve(true);
      };
      dialog.onclose = () => {
        if (!answered) resolve(false);
      };
      dialog.showModal();
    });
  }

  // ---------- shared with the Home messages screen ----------

  // assets/home-messages.js draws the Home messages screen with the same
  // sign-in, helpers and dialogs.
  window.NamiEditorKit = { sb, $, h, show, toast, plain, ask, SITE, articles: () => articles, backHome: () => { drawList(); show("viewHome"); } };

  // ---------- start ----------

  // onAuthStateChange above fires INITIAL_SESSION once the stored login
  // (or a link's) is read, and that draws the first screen.
  setMode("link");

  // If nothing has drawn after a while, say so instead of a blank page.
  setTimeout(() => {
    if (shown) return;
    $("loadingText").textContent = "This is taking longer than it should. Reload the page, or sign in again.";
    $("loadingStuck").hidden = false;
  }, 8000);
  $("reloadPage").onclick = () => location.reload();
  $("startAgain").onclick = () => {
    try {
      Object.keys(localStorage)
        .filter((key) => key.startsWith("sb-"))
        .forEach((key) => localStorage.removeItem(key));
    } catch (_) {}
    location.replace(EDITOR_URL);
  };
})();
