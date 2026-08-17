import { CaromGame } from "./game";

const root = document.getElementById("app");

if (!root) {
  throw new Error("Missing #app root");
}

const game = new CaromGame(root);
game.start();
