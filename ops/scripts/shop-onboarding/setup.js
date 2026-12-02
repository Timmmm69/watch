const form = document.querySelector("form");
const status = document.querySelector("#status");
const error = document.querySelector("#error");
const retry = document.querySelector("#retry");
const remaining = document.querySelector("#remaining");
const statusSection = remaining.closest("section");
const token = location.hash.slice(1) || sessionStorage.getItem("watch-setup");
let poll;
if (location.hash) {
  history.replaceState(null, "", location.pathname);
  sessionStorage.setItem("watch-setup", token);
}

async function request(path, body) {
  const headers = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Сервис временно недоступен");
  return data;
}

function render(data) {
  const messages = {
    invited: "Укажите данные магазина и бота, чтобы подготовить закрытый экземпляр.",
    submitted: "Данные сохранены. Магазин в очереди на подготовку.",
    preparing: "Готовим магазин. Можно закрыть эту страницу и вернуться по приглашению.",
    failed: "Не удалось завершить подготовку. Повтор продолжит настройку этого магазина.",
    ready: "Магазин «" + data.shopName + "» подготовлен. Бот — @" + data.botUsername + ".",
  };
  status.textContent = messages[data.status];
  form.hidden = data.status !== "invited";
  retry.hidden = data.status !== "failed";
  statusSection.hidden = data.remaining.length === 0;
  remaining.replaceChildren(...data.remaining.map((step) => {
    const item = document.createElement("li");
    item.textContent = step;
    return item;
  }));
  clearTimeout(poll);
  if (["submitted", "preparing"].includes(data.status)) poll = setTimeout(refresh, 2000);
}

async function refresh() {
  if (!token) {
    status.textContent = "Откройте ссылку из приглашения владельца.";
    return;
  }
  try {
    render(await request("/api/setup"));
  } catch (failure) {
    status.textContent = failure.message === "Failed to fetch" ? "Связь прервалась. Обновите страницу." : failure.message;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button");
  button.disabled = true;
  error.hidden = true;
  try {
    const input = Object.fromEntries(new FormData(form));
    render(await request("/api/setup", input));
    form.reset();
  } catch (failure) {
    error.textContent = failure.message === "Failed to fetch" ? "Связь прервалась. Повторите сохранение." : failure.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});

retry.addEventListener("click", async () => {
  retry.disabled = true;
  try {
    render(await request("/api/setup/retry", {}));
  } catch {
    status.textContent = "Не удалось начать повторную подготовку. Попробуйте ещё раз.";
  } finally {
    retry.disabled = false;
  }
});

refresh();
