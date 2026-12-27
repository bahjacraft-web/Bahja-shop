const accountMessage = document.querySelector("#account-message");

fetch("/api/session")
  .then(async (response) => {
    if (!response.ok) {
      window.location.href = "/";
      throw new Error("Session required");
    }
    return response.json();
  })
  .then(({ utilisateur }) => {
    const name = utilisateur.name || "Utilisateur";
    document.querySelector("#profile-name").textContent = name;
    document.querySelector("#profile-email").textContent = utilisateur.email || "";
    document.querySelector("#profile-avatar").textContent = name.charAt(0).toUpperCase();
    document.querySelector("#account-name").value = name;
    document.querySelector("#account-email").value = utilisateur.email || "";
    accountMessage.textContent = "";
  })
  .catch(() => {});

document.querySelector("#logout").addEventListener("click", async () => {
  try {
    await fetch("/api/logout", { method: "POST" });
  } finally {
    localStorage.removeItem("token");
    window.location.href = "/";
  }
});

document.querySelector("#save-profile").addEventListener("click", () => {
  accountMessage.textContent = "La modification du profil n'est pas encore disponible.";
});
