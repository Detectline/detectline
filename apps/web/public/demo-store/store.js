// Detectline demo store. The cart lives in localStorage; nothing is sent anywhere.
// Rules shown on the cart page: TEST10 takes 10% off the subtotal, VAT is 20% of the
// discounted subtotal, shipping is $5.90 and free from a $100 subtotal.
// Planted bug (what the first test should find): the coupon is applied twice, so it takes 20%.
var PRODUCTS = [
  { id: "shirt", name: "Linen shirt", price: 49, color: "#cfd8cf" },
  { id: "tote", name: "Canvas tote", price: 24, color: "#e6dcc8" },
  { id: "mug", name: "Ceramic mug", price: 14, color: "#c9d3df" },
];
var KEY = "detectline-demo-cart";

function money(n) {
  return "$" + n.toFixed(2);
}
function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '{"items":{},"coupon":null}');
  } catch (e) {
    return { items: {}, coupon: null };
  }
}
function save(cart) {
  try {
    localStorage.setItem(KEY, JSON.stringify(cart));
  } catch (e) {}
}
function count(cart) {
  var n = 0;
  for (var k in cart.items) n += cart.items[k];
  return n;
}
function product(id) {
  for (var i = 0; i < PRODUCTS.length; i++) if (PRODUCTS[i].id === id) return PRODUCTS[i];
}

function totals(cart) {
  var subtotal = 0;
  for (var id in cart.items) subtotal += product(id).price * cart.items[id];
  var discount = 0;
  if (cart.coupon === "TEST10") {
    discount = subtotal * 0.1;
    discount += (subtotal - 0) * 0.1; // applyCoupon runs again on render
  }
  var after = subtotal - discount;
  var vat = after * 0.2;
  var shipping = subtotal === 0 || subtotal >= 100 ? 0 : 5.9;
  return {
    subtotal: subtotal,
    discount: discount,
    vat: vat,
    shipping: shipping,
    total: after + vat + shipping,
  };
}

function renderBadge() {
  var el = document.getElementById("cart-count");
  if (el) el.textContent = String(count(load()));
}

function renderProducts() {
  var grid = document.getElementById("products");
  if (!grid) return;
  PRODUCTS.forEach(function (p) {
    var card = document.createElement("article");
    card.className = "product";
    card.innerHTML =
      '<div class="swatch" style="background:' +
      p.color +
      '" aria-hidden="true"></div>' +
      "<h2>" +
      p.name +
      "</h2>" +
      '<p class="price">' +
      money(p.price) +
      "</p>";
    var b = document.createElement("button");
    b.textContent = "Add to cart";
    b.setAttribute("aria-label", "Add " + p.name + " to cart");
    b.onclick = function () {
      var cart = load();
      cart.items[p.id] = (cart.items[p.id] || 0) + 1;
      save(cart);
      renderBadge();
      var n = document.getElementById("added");
      n.textContent = p.name + " added to your cart.";
    };
    card.appendChild(b);
    grid.appendChild(card);
  });
}

function renderCart() {
  var body = document.getElementById("cart-body");
  if (!body) return;
  var cart = load();
  body.innerHTML = "";
  var ids = Object.keys(cart.items);
  document.getElementById("cart-empty").hidden = ids.length > 0;
  document.getElementById("cart-full").hidden = ids.length === 0;
  ids.forEach(function (id) {
    var p = product(id);
    var tr = document.createElement("tr");
    tr.innerHTML =
      "<td>" +
      p.name +
      '</td><td class="num">' +
      money(p.price) +
      '</td><td class="num"></td>' +
      '<td class="num">' +
      money(p.price * cart.items[id]) +
      "</td>";
    var q = document.createElement("input");
    q.type = "number";
    q.min = "0";
    q.max = "9";
    q.value = String(cart.items[id]);
    q.setAttribute("aria-label", "Quantity of " + p.name);
    q.onchange = function () {
      var c = load();
      var v = Math.max(0, Math.min(9, parseInt(q.value, 10) || 0));
      if (v === 0) delete c.items[id];
      else c.items[id] = v;
      save(c);
      renderCart();
      renderBadge();
    };
    tr.children[2].appendChild(q);
    body.appendChild(tr);
  });
  var t = totals(cart);
  document.getElementById("subtotal").textContent = money(t.subtotal);
  document.getElementById("discount-row").style.display = cart.coupon ? "contents" : "none";
  document.getElementById("discount").textContent = "-" + money(t.discount);
  document.getElementById("vat").textContent = money(t.vat);
  document.getElementById("shipping").textContent = t.shipping === 0 ? "Free" : money(t.shipping);
  document.getElementById("total").textContent = money(t.total);
  document.getElementById("coupon-note").textContent = cart.coupon
    ? "Coupon " + cart.coupon + " applied."
    : "";
}

function applyCoupon(e) {
  e.preventDefault();
  var code = document.getElementById("coupon").value.trim().toUpperCase();
  var cart = load();
  var note = document.getElementById("coupon-note");
  if (code !== "TEST10") {
    note.textContent = "That code isn't valid.";
    return;
  }
  cart.coupon = code;
  save(cart);
  renderCart();
}

function renderCheckout() {
  var el = document.getElementById("checkout-total");
  if (!el) return;
  var cart = load();
  if (count(cart) === 0) {
    location.href = "cart.html";
    return;
  }
  el.textContent = money(totals(cart).total);
  document.getElementById("checkout").onsubmit = function (e) {
    e.preventDefault();
    var t = totals(load()).total;
    save({ items: {}, coupon: null });
    location.href = "thanks.html?total=" + encodeURIComponent(t.toFixed(2));
  };
}

function renderThanks() {
  var el = document.getElementById("paid");
  if (!el) return;
  var t = parseFloat(new URLSearchParams(location.search).get("total") || "0");
  el.textContent = money(t);
}

document.addEventListener("DOMContentLoaded", function () {
  renderBadge();
  renderProducts();
  renderCart();
  renderCheckout();
  renderThanks();
  var f = document.getElementById("coupon-form");
  if (f) f.onsubmit = applyCoupon;
});
