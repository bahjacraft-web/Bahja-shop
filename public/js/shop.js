const grid = document.querySelector("#product-grid");
const status = document.querySelector("#product-status");
const search = document.querySelector("#search");
const adminMenuToggle = document.querySelector("#admin-menu-toggle");
const adminMenu = document.querySelector("#admin-menu");
const cartCount = document.querySelector("#cart-count");
const cartToggle = document.querySelector("#cart-toggle");
const cartItemsElement = document.querySelector("#cart-items");
const cartEmpty = document.querySelector("#cart-empty");
const checkoutMessage = document.querySelector("#checkout-message");
const checkoutForm = document.querySelector("#checkout-form");
const orderConfirmation = document.querySelector("#order-confirmation");
const placeOrderButton = document.querySelector("#place-order");
const CART_STORAGE_KEY = "bahja-shop-cart-v1";
const cart = new Map();
let products = [];
let quote = null;
let quoteRequest = 0;
let idempotencyKey = createUuid();
let cartRestoreMessage = "";
let orderSubmitting = false;

function createUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function formatMad(value) {
  return `${new Intl.NumberFormat("fr-MA", { maximumFractionDigits: 2 }).format(value)} MAD`;
}

function setAdminMenuOpen(open) {
  adminMenu.classList.toggle("is-open", open);
  adminMenuToggle.classList.toggle("is-open", open);
  adminMenuToggle.setAttribute("aria-expanded", String(open));
  adminMenu.setAttribute("aria-hidden", String(!open));
  adminMenuToggle.setAttribute(
    "aria-label",
    open ? "Fermer le menu administrateur" : "Ouvrir le menu administrateur",
  );
}

fetch("/api/session")
  .then((response) => response.ok ? response.json() : null)
  .then((data) => {
    if (data && data.utilisateur.role === "seller") {
      adminMenuToggle.classList.remove("hidden");
    }
  })
  .catch(() => {});

adminMenuToggle.addEventListener("click", () => {
  setAdminMenuOpen(adminMenuToggle.getAttribute("aria-expanded") !== "true");
});

adminMenu.addEventListener("click", (event) => {
  if (event.target.closest("a")) setAdminMenuOpen(false);
});

document.addEventListener("click", (event) => {
  if (!event.target.closest("#admin-menu") && !event.target.closest("#admin-menu-toggle")) {
    setAdminMenuOpen(false);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && adminMenuToggle.getAttribute("aria-expanded") === "true") {
    setAdminMenuOpen(false);
    adminMenuToggle.focus();
  }
});

function renderProducts() {
  const query = search.value.trim().toLowerCase();
  const filtered = products.filter((product) =>
    String(product.name || product.title || "").toLowerCase().includes(query),
  );

  grid.replaceChildren();
  for (const product of filtered) {
    const card = document.createElement("article");
    card.className = "product-card";
    const imageFrame = document.createElement("div");
    imageFrame.className = "product-card-image";
    if (product.imageUrl) {
      const image = document.createElement("img");
      image.src = product.imageUrl;
      image.alt = product.name || "Produit Bahja Shop";
      image.loading = "lazy";
      imageFrame.append(image);
    } else {
      const placeholder = document.createElement("span");
      placeholder.className = "product-card-placeholder";
      placeholder.textContent = "Bahja";
      imageFrame.append(placeholder);
    }

    const details = document.createElement("div");
    details.className = "product-card-details";
    const title = document.createElement("h3");
    title.textContent = product.name || "Produit";
    const price = document.createElement("p");
    price.className = "product-card-price";
    price.textContent = formatMad(product.discountPrice ?? product.price);
    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.className = "secondary-button add-to-cart";
    addButton.dataset.productId = String(product._id);
    addButton.textContent = Number(product.stock) > 0 ? "Ajouter au panier" : "Indisponible";
    addButton.disabled = orderSubmitting || !Number.isSafeInteger(product.stock) || product.stock < 1;
    details.append(title, price, addButton);
    card.append(imageFrame, details);
    grid.append(card);
  }
  status.textContent = filtered.length ? `${filtered.length} produit(s)` : "Aucun produit trouvé.";
}

function renderCart() {
  cartItemsElement.replaceChildren();
  cartEmpty.hidden = cart.size > 0;
  const itemCount = [...cart.values()].reduce((total, entry) => total + entry.quantity, 0);
  cartCount.textContent = String(itemCount);
  cartToggle.setAttribute(
    "aria-label",
    `Voir le panier, ${itemCount} article${itemCount === 1 ? "" : "s"}`,
  );
  for (const [productId, entry] of cart) {
    const item = document.createElement("li");
    item.className = "cart-item";
    const name = document.createElement("span");
    name.className = "cart-item-name";
    name.textContent = entry.product.name;
    const amount = document.createElement("strong");
    amount.textContent = formatMad(
      Number(entry.product.discountPrice ?? entry.product.price) * entry.quantity,
    );
    const controls = document.createElement("div");
    controls.className = "cart-item-controls";
    for (const [action, label] of [["decrease", "−"], ["increase", "+"], ["remove", "Retirer"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "cart-control";
      button.dataset.cartAction = action;
      button.dataset.productId = productId;
      button.setAttribute("aria-label", action === "remove" ? "Retirer le produit" : label);
      button.textContent = label;
      button.disabled = orderSubmitting;
      controls.append(button);
    }
    const quantity = document.createElement("span");
    quantity.textContent = String(entry.quantity);
    controls.insertBefore(quantity, controls.children[1]);
    item.append(name, amount, controls);
    cartItemsElement.append(item);
  }
  placeOrderButton.disabled = orderSubmitting || cart.size === 0 || !quote;
}

function saveCart() {
  try {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      idempotencyKey,
      items: [...cart].map(([productId, entry]) => ({ productId, quantity: entry.quantity })),
    }));
  } catch {
    checkoutMessage.textContent = "Le panier ne peut pas être enregistré sur cet appareil.";
  }
}

function restoreCart() {
  let savedItems;
  try {
    const stored = localStorage.getItem(CART_STORAGE_KEY);
    if (!stored) return;
    const savedCart = JSON.parse(stored);
    if (!savedCart || typeof savedCart !== "object" || Array.isArray(savedCart) ||
      !Array.isArray(savedCart.items)) {
      throw new Error("Le panier enregistré est invalide.");
    }
    if (
      typeof savedCart.idempotencyKey === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(savedCart.idempotencyKey)
    ) {
      idempotencyKey = savedCart.idempotencyKey;
    } else {
      cartRestoreMessage = "La clé du panier enregistré était invalide; elle a été renouvelée.";
    }
    savedItems = savedCart.items;
  } catch (error) {
    cartRestoreMessage = error.message || "Le panier enregistré n'a pas pu être lu.";
    return;
  }

  let skippedItems = false;
  for (const item of savedItems) {
    if (
      !item ||
      typeof item.productId !== "string" ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1
    ) {
      skippedItems = true;
      continue;
    }
    const product = products.find((entry) => String(entry._id) === item.productId);
    if (!product || !Number.isSafeInteger(product.stock) || product.stock < 1) {
      skippedItems = true;
      continue;
    }
    const quantity = Math.min(item.quantity, product.stock);
    cart.set(item.productId, { product, quantity });
    if (quantity !== item.quantity) skippedItems = true;
  }
  if (skippedItems) {
    cartRestoreMessage = "Certains articles enregistrés ne sont plus disponibles ou leur stock a changé.";
    saveCart();
  }
}

async function refreshQuote() {
  const currentRequest = ++quoteRequest;
  quote = null;
  document.querySelector("#cart-subtotal").textContent = "—";
  document.querySelector("#delivery-fee").textContent = "—";
  document.querySelector("#delivery-estimate").textContent = "—";
  document.querySelector("#cart-total").textContent = "—";
  renderCart();
  if (!cart.size) {
    checkoutMessage.textContent = cartRestoreMessage;
    document.querySelector("#cart-subtotal").textContent = formatMad(0);
    document.querySelector("#delivery-fee").textContent = "—";
    document.querySelector("#delivery-estimate").textContent = "—";
    document.querySelector("#cart-total").textContent = "—";
    return;
  }

  checkoutMessage.textContent = "Calcul du total…";
  try {
    const response = await fetch("/api/checkout/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [...cart].map(([productId, entry]) => ({
          productId,
          quantity: entry.quantity,
        })),
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de calculer le total.");
    if (currentRequest !== quoteRequest) return;
    quote = data;
    document.querySelector("#cart-subtotal").textContent = formatMad(data.subtotalAmount);
    document.querySelector("#delivery-fee").textContent = formatMad(data.deliveryFee);
    document.querySelector("#delivery-estimate").textContent = data.deliveryEstimate;
    document.querySelector("#cart-total").textContent = formatMad(data.totalAmount);
    checkoutMessage.textContent = "Total calculé depuis les prix actuels de la boutique.";
  } catch (error) {
    if (currentRequest !== quoteRequest) return;
    checkoutMessage.textContent = error.message || "Impossible de calculer le total.";
  }
  renderCart();
}

grid.addEventListener("click", (event) => {
  if (orderSubmitting) return;
  const button = event.target.closest("[data-product-id]");
  if (!button) return;
  const product = products.find((entry) => String(entry._id) === button.dataset.productId);
  if (!product) return;
  const current = cart.get(button.dataset.productId);
  const quantity = (current ? current.quantity : 0) + 1;
  if (quantity > product.stock) {
    checkoutMessage.textContent = "La quantité dépasse le stock disponible.";
    return;
  }
  cart.set(button.dataset.productId, { product, quantity });
  idempotencyKey = createUuid();
  saveCart();
  renderCart();
  refreshQuote();
});

cartItemsElement.addEventListener("click", (event) => {
  if (orderSubmitting) return;
  const button = event.target.closest("[data-cart-action]");
  if (!button) return;
  const entry = cart.get(button.dataset.productId);
  if (!entry) return;
  if (button.dataset.cartAction === "remove" || (button.dataset.cartAction === "decrease" && entry.quantity === 1)) {
    cart.delete(button.dataset.productId);
  } else if (button.dataset.cartAction === "decrease") {
    entry.quantity -= 1;
  } else if (button.dataset.cartAction === "increase") {
    entry.quantity = Math.min(entry.quantity + 1, entry.product.stock);
  }
  idempotencyKey = createUuid();
  saveCart();
  renderCart();
  refreshQuote();
});

search.addEventListener("input", renderProducts);

checkoutForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!cart.size) {
    checkoutMessage.textContent = "Ajoutez au moins un article au panier avant de confirmer.";
    return;
  }
  if (!quote) {
    checkoutMessage.textContent = "Le total n'est pas encore disponible. Vérifiez le panier puis réessayez.";
    return;
  }
  if (orderSubmitting) return;
  orderSubmitting = true;
  renderProducts();
  renderCart();
  placeOrderButton.disabled = true;
  checkoutMessage.textContent = "Enregistrement de votre commande…";
  try {
    const response = await fetch("/api/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        ...Object.fromEntries(new FormData(checkoutForm)),
        paymentMethod: "cod",
        items: [...cart].map(([productId, entry]) => ({
          productId,
          quantity: entry.quantity,
        })),
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.message || "La commande n'a pas pu être enregistrée.");
    }
    checkoutForm.hidden = true;
    document.querySelector(".checkout-cart").hidden = true;
    document.querySelector("#confirmation-number").textContent =
      `Numéro de commande : ${data.order.orderNumber}`;
    document.querySelector("#confirmation-total").textContent =
      `Total : ${formatMad(data.order.totalAmount)} (livraison ${formatMad(data.order.deliveryFee)} incluse).`;
    orderConfirmation.hidden = false;
    cart.clear();
    idempotencyKey = createUuid();
    saveCart();
    renderCart();
  } catch (error) {
    orderSubmitting = false;
    checkoutMessage.textContent = error.message || "La commande n'a pas pu être enregistrée.";
    renderProducts();
    renderCart();
  }
});

fetch("/api/products")
  .then((response) => {
    if (!response.ok) throw new Error("Chargement impossible.");
    return response.json();
  })
  .then((data) => {
    if (!Array.isArray(data.products)) throw new Error("La liste des produits reçue est invalide.");
    products = data.products;
    restoreCart();
    renderProducts();
    renderCart();
    if (cart.size) refreshQuote();
    else if (cartRestoreMessage) checkoutMessage.textContent = cartRestoreMessage;
  })
  .catch(() => {
    status.textContent = "Impossible de charger les produits.";
  });
