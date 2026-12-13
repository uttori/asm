/** Game registrations belong to the executable. Load the implementation only for projects that select it. */
export const gamePlugins = [
    ["secret-of-mana", async () => (await import("#game-secret-of-mana")).default],
];
//# sourceMappingURL=plugins.js.map