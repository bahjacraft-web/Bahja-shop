const loginForm = document.querySelector("#login-form");
const loginMessage = document.querySelector("#login-message");
const password = document.querySelector("#password");
const passwordToggle = document.querySelector(".password-toggle");

passwordToggle.addEventListener("click", () => {
  const show = password.type === "password";
  password.type = show ? "text" : "password";
  passwordToggle.textContent = show ? "Masquer" : "Afficher";
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = loginForm.querySelector("button[type='submit']");
  submitButton.disabled = true;
  loginMessage.textContent = "Connexion en cours...";

  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(loginForm))),
    });
    const data = await response.json();

    if (!response.ok) {
      loginMessage.textContent = data.message || "Connexion impossible.";
      return;
    }

    localStorage.removeItem("token");
    loginMessage.textContent = "Connexion réussie.";
    window.location.href = data.utilisateur && data.utilisateur.role === "seller"
      ? "/admin.html"
      : "/shop.html";
  } catch (error) {
    loginMessage.textContent = "Impossible de joindre le serveur.";
  } finally {
    submitButton.disabled = false;
  }
});
