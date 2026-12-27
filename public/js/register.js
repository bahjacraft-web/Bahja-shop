const form = document.querySelector("#register-form");
const message = document.querySelector("#message");
const password = document.querySelector("#password");
const passwordToggle = document.querySelector(".password-toggle");

passwordToggle.addEventListener("click", () => {
  const show = password.type === "password";
  password.type = show ? "text" : "password";
  passwordToggle.textContent = show ? "Masquer" : "Afficher";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = form.querySelector("button[type='submit']");
  submitButton.disabled = true;
  message.textContent = "Création du compte...";

  try {
    const response = await fetch("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    const data = await response.json();

    if (!response.ok) {
      message.textContent = data.message || "Inscription impossible.";
      return;
    }

    message.textContent = "Compte créé. Redirection...";
    setTimeout(() => { window.location.href = "/"; }, 500);
  } catch (error) {
    message.textContent = "Impossible de joindre le serveur.";
  } finally {
    submitButton.disabled = false;
  }
});
