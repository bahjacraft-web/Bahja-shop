const shell = document.querySelector(".app-shell");
const sidebarToggle = document.querySelector("#sidebar-toggle");
const sidebar = document.querySelector("#admin-sidebar");
const productForm = document.querySelector("#product-form");
const productMessage = document.querySelector("#product-message");
const productList = document.querySelector("#admin-products");
const imageInput = document.querySelector("#product-image");
const imagePreview = document.querySelector("#image-preview");
const supplierForm = document.querySelector("#supplier-import-form");
const supplierMessage = document.querySelector("#supplier-import-message");
const ordersBody = document.querySelector("#orders-body");
const ordersMessage = document.querySelector("#orders-message");
let previewUrl = null;

function formatMad(value) {
  if (value === null || value === undefined || value === "") return "—";
  const amount = Number(value);
  return Number.isFinite(amount)
    ? `${new Intl.NumberFormat("fr-MA", { maximumFractionDigits: 2 }).format(amount)} MAD`
    : "—";
}

sidebarToggle.addEventListener("click", () => {
  const mobile = window.matchMedia("(max-width: 900px)").matches;
  const isOpen = shell.classList.toggle(mobile ? "sidebar-open" : "sidebar-collapsed");
  sidebarToggle.setAttribute("aria-expanded", String(mobile ? isOpen : !isOpen));
  sidebarToggle.setAttribute(
    "aria-label",
    mobile ? (isOpen ? "Fermer le menu" : "Ouvrir le menu") :
      (isOpen ? "Développer le menu" : "Réduire le menu"),
  );
});

sidebar.addEventListener("click", (event) => {
  if (window.matchMedia("(max-width: 900px)").matches && event.target.closest("a")) {
    shell.classList.remove("sidebar-open");
    sidebarToggle.setAttribute("aria-expanded", "false");
  }
});

window.addEventListener("resize", () => {
  shell.classList.remove("sidebar-open", "sidebar-collapsed");
  sidebarToggle.setAttribute("aria-expanded", "true");
});

const sessionReady = fetch("/api/session")
  .then(async (response) => {
    if (!response.ok) throw new Error("Session required");
    const data = await response.json();
    if (!data.utilisateur || data.utilisateur.role !== "seller") {
      window.location.replace("/shop.html");
      return null;
    }

    const name = data.utilisateur.name || "vendeur";
    document.querySelector("#admin-welcome").textContent = `Bonjour ${name}`;
    document.querySelector("#admin-avatar").textContent = name.charAt(0).toUpperCase();
    return data.utilisateur;
  })
  .catch(() => {
    window.location.replace("/");
    return null;
  });

document.querySelector("#admin-logout").addEventListener("click", async (event) => {
  event.preventDefault();
  try {
    await fetch("/api/logout", { method: "POST" });
  } finally {
    localStorage.removeItem("token");
    window.location.href = "/";
  }
});

imageInput.addEventListener("change", () => {
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }
  const file = imageInput.files[0];
  if (!file) {
    imagePreview.hidden = true;
    imagePreview.removeAttribute("src");
    return;
  }
  previewUrl = URL.createObjectURL(file);
  imagePreview.src = previewUrl;
  imagePreview.hidden = false;
});

function createTextCell(value) {
  const cell = document.createElement("td");
  cell.textContent = String(value ?? "—");
  return cell;
}

function createProductEditField(labelText, name, value, options = {}) {
  const field = document.createElement("label");
  field.className = "field";
  const label = document.createElement("span");
  label.textContent = labelText;

  const control = options.multiline
    ? document.createElement("textarea")
    : document.createElement("input");
  control.className = "form-input";
  control.name = name;
  if (options.multiline) control.rows = 3;
  if (options.type) control.type = options.type;
  if (options.min !== undefined) control.min = options.min;
  if (options.step !== undefined) control.step = options.step;
  if (options.maxLength !== undefined) control.maxLength = options.maxLength;
  if (options.required) control.required = true;
  if (options.readOnly) control.readOnly = true;
  if (options.accept) control.accept = options.accept;
  if (options.type !== "file") control.value = String(value ?? "");

  field.append(label, control);
  return field;
}

function safeSupplierLink(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const link = document.createElement("a");
    link.className = "secondary-button supplier-link";
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Acheter chez le fournisseur";
    return link;
  } catch {
    return null;
  }
}

function renderAdminProducts(items) {
  productList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "Aucun produit pour le moment.";
    productList.append(empty);
    return;
  }

  for (const product of items) {
    const card = document.createElement("article");
    card.className = "admin-product-card";
    if (product.imageUrl) {
      const image = document.createElement("img");
      image.src = product.imageUrl;
      image.alt = "";
      image.loading = "lazy";
      card.append(image);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "admin-product-placeholder";
      placeholder.textContent = "B";
      card.append(placeholder);
    }

    const details = document.createElement("div");
    details.className = "admin-product-details";
    const title = document.createElement("h3");
    title.textContent = product.name || product.title || "Produit";
    const type = document.createElement("p");
    type.textContent = `${product.sourceType === "supplier" ? "Fournisseur" : "Propre"}${product.sku ? ` · SKU ${product.sku}` : ""}`;
    const meta = document.createElement("p");
    meta.textContent = `Coût : ${formatMad(product.costPrice)} · Prix : ${formatMad(product.price)} · Profit estimé : ${formatMad(product.estimatedProfit)} · Stock : ${product.stock ?? 0}`;
    const badge = document.createElement("span");
    badge.className = `product-badge ${product.status === "active" ? "is-active" : "is-draft"}`;
    badge.textContent = product.status === "active" ? "En ligne" : "Brouillon";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "secondary-button product-status-button";
    toggle.dataset.productId = String(product._id);
    toggle.dataset.nextStatus = product.status === "active" ? "draft" : "active";
    toggle.textContent = product.status === "active" ? "Mettre en brouillon" : "Publier";
    details.append(title, type, meta, badge, toggle);
    const supplierLink = safeSupplierLink(product.supplierUrl);
    if (supplierLink) details.append(supplierLink);
    card.append(details);

    const editDetails = document.createElement("details");
    editDetails.className = "admin-product-edit";
    const summary = document.createElement("summary");
    summary.textContent = "Modifier les informations";
    const editForm = document.createElement("form");
    editForm.className = "admin-product-edit-form";
    editForm.dataset.productId = String(product._id);
    const editFields = [
      createProductEditField("Nom", "name", product.name || product.title, {
        maxLength: 120,
        required: true,
      }),
    ];
    if (product.sourceType === "supplier") {
      editFields.push(createProductEditField("Coût fournisseur (MAD)", "costPrice", product.costPrice, {
        type: "number",
        min: "0.01",
        step: "0.01",
        required: product.status === "active",
      }));
    }
    editFields.push(
      createProductEditField(
        product.sourceType === "supplier" ? "Prix calculé (MAD)" : "Prix (MAD)",
        "price",
        product.price,
        {
          type: "number",
          min: "0",
          step: "0.01",
          required: product.status === "active",
          readOnly: product.sourceType === "supplier",
        },
      ),
      createProductEditField("Prix remisé (optionnel)", "discountPrice", product.discountPrice, {
        type: "number",
        min: "0.01",
        step: "0.01",
      }),
      createProductEditField("Stock", "stock", product.stock, {
        type: "number",
        min: "0",
        step: "1",
        required: true,
      }),
      createProductEditField("Description", "description", product.description, {
        multiline: true,
        maxLength: 5000,
      }),
      createProductEditField("Remplacer l'image (optionnel)", "image", "", {
        type: "file",
        accept: "image/jpeg,image/png,image/webp",
      }),
    );
    editForm.append(...editFields);
    const saveEdit = document.createElement("button");
    saveEdit.type = "submit";
    saveEdit.className = "primary-button";
    saveEdit.textContent = "Enregistrer les modifications";
    editForm.append(saveEdit);
    editDetails.append(summary, editForm);
    card.append(editDetails);
    productList.append(card);
  }
}

async function loadAdminProducts() {
  if (!(await sessionReady)) return;
  productList.textContent = "Chargement des produits…";
  try {
    const response = await fetch("/api/admin/products");
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de charger les produits.");
    renderAdminProducts(data.products || []);
  } catch (error) {
    productList.textContent = error.message || "Impossible de charger les produits.";
  }
}

productList.addEventListener("click", async (event) => {
  const button = event.target.closest(".product-status-button");
  if (!button) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/admin/products/${encodeURIComponent(button.dataset.productId)}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: button.dataset.nextStatus }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de modifier le produit.");
    productMessage.textContent = data.message;
    await loadAdminProducts();
    await loadStats();
  } catch (error) {
    productMessage.textContent = error.message || "Impossible de modifier le produit.";
  } finally {
    button.disabled = false;
  }
});

productList.addEventListener("submit", async (event) => {
  const form = event.target.closest(".admin-product-edit-form");
  if (!form) return;
  event.preventDefault();
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  productMessage.textContent = "Enregistrement des modifications…";
  try {
    if (!(await sessionReady)) throw new Error("Session vendeur expirée.");
    const response = await fetch(
      `/api/admin/products/${encodeURIComponent(form.dataset.productId)}`,
      { method: "PATCH", body: new FormData(form) },
    );
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de modifier le produit.");
    productMessage.textContent = data.message;
    await loadAdminProducts();
    await loadStats();
  } catch (error) {
    productMessage.textContent = error.message || "Impossible de modifier le produit.";
  } finally {
    button.disabled = false;
  }
});

productForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = document.querySelector("#product-submit");
  const formData = new FormData(productForm);
  const status = formData.has("status") ? "active" : "draft";
  formData.set("status", status);
  submitButton.disabled = true;
  productMessage.textContent = "Import de l'image et enregistrement du produit…";
  try {
    if (!(await sessionReady)) throw new Error("Session vendeur expirée.");
    const response = await fetch("/api/admin/products", { method: "POST", body: formData });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible d'ajouter le produit.");
    productMessage.textContent = data.message;
    productForm.reset();
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    imagePreview.hidden = true;
    imagePreview.removeAttribute("src");
    document.querySelector("#product-stock").value = "1";
    document.querySelector("[name='status']").checked = true;
    await loadAdminProducts();
    await loadStats();
  } catch (error) {
    productMessage.textContent = error.message || "Une erreur est survenue.";
  } finally {
    submitButton.disabled = false;
  }
});

supplierForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = document.querySelector("#supplier-import-submit");
  submitButton.disabled = true;
  supplierMessage.textContent = "Validation et import du produit…";
  const imageUrls = document.querySelector("#supplier-image-urls").value
    .split(/\r?\n/)
    .map((url) => url.trim())
    .filter(Boolean);
  const item = {
    sku: document.querySelector("#supplier-sku").value.trim(),
    title: document.querySelector("#supplier-title").value.trim(),
    description: document.querySelector("#supplier-description").value.trim(),
    imageUrl: document.querySelector("#supplier-image-url").value.trim(),
    imageUrls,
    costPrice: document.querySelector("#supplier-cost").value,
    supplierUrl: document.querySelector("#supplier-url").value.trim(),
    categorySlug: document.querySelector("#supplier-category").value.trim(),
    stock: document.querySelector("#supplier-stock").value,
  };
  const draft = document.querySelector("#supplier-draft").checked;
  const query = draft ? "?draft=true" : "";

  try {
    if (!(await sessionReady)) throw new Error("Session vendeur expirée.");
    const imageFile = document.querySelector("#supplier-image-file").files[0];
    let response;
    if (imageFile) {
      const formData = new FormData();
      formData.append("product", JSON.stringify(item));
      formData.append("image", imageFile);
      response = await fetch(`/api/admin/products/import-trending/upload${query}`, {
        method: "POST",
        body: formData,
      });
    } else {
      response = await fetch(`/api/admin/products/import-trending${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([item]),
      });
    }
    const data = await response.json();
    const result = Array.isArray(data.results) ? data.results[0] : data;
    if (!response.ok || result.success === false) {
      throw new Error(result.message || data.message || "Import impossible.");
    }
    supplierMessage.textContent = result.success
      ? "Produit importé. Les articles incomplets restent en brouillon."
      : data.message || "Import terminé.";
    supplierForm.reset();
    await loadAdminProducts();
    await loadStats();
  } catch (error) {
    supplierMessage.textContent = error.message || "Import impossible.";
  } finally {
    submitButton.disabled = false;
  }
});

async function loadOrders() {
  if (!(await sessionReady)) return;
  try {
    const response = await fetch("/api/admin/orders");
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de charger les commandes.");
    renderOrders(data.orders || []);
  } catch (error) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.textContent = error.message || "Impossible de charger les commandes.";
    row.append(cell);
    ordersBody.replaceChildren(row);
  }
}

function renderOrders(items) {
  ordersBody.replaceChildren();
  if (!items.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.textContent = "Aucune commande.";
    row.append(cell);
    ordersBody.append(row);
    return;
  }

  const statuses = ["pending", "confirmed", "shipped", "delivered", "cancelled"];
  for (const order of items) {
    const row = document.createElement("tr");
    row.append(createTextCell(order.orderNumber || order._id));
    const delivery = document.createElement("td");
    const deliveryInfo = order.delivery || {};
    delivery.textContent = [
      deliveryInfo.name,
      deliveryInfo.phone,
      deliveryInfo.city,
      deliveryInfo.address,
    ].filter(Boolean).join(" · ") || "Informations non disponibles";
    row.append(delivery);

    const productCell = document.createElement("td");
    for (const item of order.items || []) {
      const itemLine = document.createElement("div");
      itemLine.className = "admin-order-item";
      const description = document.createElement("span");
      description.textContent = `${item.name || "Produit"} × ${item.quantity} · ${formatMad(item.price)} / unité · coût ${formatMad(item.costPrice)} · profit estimé ${formatMad(item.estimatedProfit)}`;
      itemLine.append(description);
      const supplierLink = safeSupplierLink(item.supplierUrl);
      if (supplierLink) itemLine.append(supplierLink);
      productCell.append(itemLine);
    }
    row.append(productCell, createTextCell(formatMad(order.totalAmount)));

    const paymentCell = document.createElement("td");
    const paymentSelect = document.createElement("select");
    paymentSelect.name = "paymentStatus";
    paymentSelect.className = "admin-select";
    for (const value of ["unpaid", "paid"]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value === "paid" ? "Payée" : "Impayée";
      paymentSelect.append(option);
    }
    paymentSelect.value = order.paymentStatus === "paid" ? "paid" : "unpaid";
    paymentCell.append(paymentSelect);
    row.append(paymentCell);

    const actionCell = document.createElement("td");
    const statusSelect = document.createElement("select");
    statusSelect.name = "status";
    statusSelect.className = "admin-select";
    for (const value of statuses) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      statusSelect.append(option);
    }
    statusSelect.value = statuses.includes(order.status) ? order.status : "pending";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "secondary-button order-save";
    save.dataset.orderId = String(order._id);
    save.textContent = "Enregistrer";
    actionCell.append(statusSelect, save);
    row.append(actionCell);
    ordersBody.append(row);
  }
}

ordersBody.addEventListener("click", async (event) => {
  const button = event.target.closest(".order-save");
  if (!button) return;
  const row = button.closest("tr");
  button.disabled = true;
  ordersMessage.textContent = "Mise à jour de la commande…";
  try {
    const response = await fetch(`/api/admin/orders/${encodeURIComponent(button.dataset.orderId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: row.querySelector("[name='status']").value,
        paymentStatus: row.querySelector("[name='paymentStatus']").value,
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de modifier la commande.");
    ordersMessage.textContent = "Commande mise à jour.";
    await loadOrders();
    await loadStats();
  } catch (error) {
    ordersMessage.textContent = error.message || "Impossible de modifier la commande.";
  } finally {
    button.disabled = false;
  }
});

async function loadStats() {
  if (!(await sessionReady)) return;
  try {
    const response = await fetch("/api/admin/stats");
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Impossible de charger les statistiques.");
    document.querySelector("#revenue").textContent = formatMad(data.totalRevenue);
    document.querySelector("#estimated-profit").textContent = formatMad(data.estimatedProfit);
    document.querySelector("#orders-count").textContent = data.totalCodOrders;
    document.querySelector("#products-count").textContent = data.activeProducts;
  } catch (error) {
    ordersMessage.textContent = error.message || "Impossible de charger les statistiques.";
  }
}

document.querySelector("#refresh-products").addEventListener("click", loadAdminProducts);
loadAdminProducts();
loadOrders();
loadStats();
