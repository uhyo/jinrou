#!/usr/bin/env node
// Run with node debug-script/test-attack-resistance.js. No DB or server needed.
'use strict';

const assert = require('assert').strict;
require('coffee-script/register');
global.Config = require('../config.default/app.coffee');
global.M = { games: { insertOne() {} } };
const ss = { publish: { channel() {}, user() {} } };

// Capture the internal Game class without saving logs to the database.
let Game;
require('../server/libs/savelogs.coffee').LogSaver = function (game) {
  Game = game.constructor;
  this.saveLog = () => {};
};
require('../server/rpc/game/game.coffee').newGame({ id: 1 }, ss);

function room(...roles) {
  const players = roles.map((role, i) => {
    const id = String(i);
    const profile = { id, realid: id, name: id, dead: false };
    const player = typeof role === 'string' ? { type: role } : role;
    if (player.Complex_main) player.Complex_main.id = id;
    return Object.assign(profile, player);
  });
  // Restore without starting a phase timer.
  const doc = { day: 2, finished: true, rule: {}, gamelogs: [], players };
  const game = Game.unserialize(doc, ss);
  game.finished = false;
  game.splashjobinfo = () => {};
  return game;
}

function protectedHuman(type) {
  return {
    type: 'Complex',
    Complex_type: type,
    Complex_main: { type: 'Human', dead: false },
  };
}

const wolves = ['werewolf', 'trickedWerewolf'];
const attackerTargeted = ['vampire', 'landmineAssassinate', 'doomsdayYandere'];
const guardableNonWolf = [...attackerTargeted, 'nineTailedFox'];
const attacks = [...wolves, ...guardableNonWolf, 'dog'];
const indirect = ['werewolf2', 'vampire2', 'trap', 'poison', 'punish', 'gmpunish'];

function checkInteractions() {
  for (const found of [...attacks, ...indirect]) {
    const game = room('Fox', protectedHuman('TrapGuarded'), 'Human', 'Werewolf');
    const [fox, guarded, attacker, wolf] = game.players;
    fox.die(game, found, attacker.id);
    assert.equal(fox.dead, ![...wolves, 'landmineAssassinate'].includes(found), found);
    guarded.die(game, found, attacker.id);
    assert.equal(guarded.dead, !['werewolf', ...guardableNonWolf].includes(found), found);
    assert.equal(wolf.found === 'trap', found === 'werewolf', found);
    assert.equal(attacker.found === 'trap', guardableNonWolf.includes(found), found);
  }

  for (const role of ['Poisoner', 'Cat']) {
    for (const found of [...wolves, ...attackerTargeted]) {
      for (const rule of ['selector', '']) {
        // Use distinct players to distinguish the source from a random attacking wolf.
        const game = room(role, 'Human', 'Werewolf');
        const [victim, source, wolf] = game.players;
        game.rule.poisonwolf = rule;
        victim.die(game, found, source.id);
        const hitWolf = wolves.includes(found) && rule !== 'selector';
        assert.equal(wolf.dead, hitWolf, found);
        assert.equal(source.dead, !hitWolf, found);
      }
    }
    for (const found of ['nineTailedFox', 'gmpunish']) {
      const game = room(role, 'Human', 'Werewolf');
      const [victim, source, wolf] = game.players;
      victim.die(game, found, source.id);
      assert.equal(victim.dead, true, found);
      assert.equal(source.dead || wolf.dead, false, found + ' must not trigger revenge');
    }
    const game = room(role, 'Human');
    game.players[0].die(game, 'punish');
    assert.equal(game.players[1].found, 'poison', 'punish');

    // Both the attacking dog and an unrelated survivor can be poisoned.
    for (const dog of ['Dog', 'MadDog']) {
      for (const draw of [0.1, 0.9]) {
        const night = room(role, dog, 'Human');
        const [victim, attacker, bystander] = night.players;
        if (dog === 'Dog') attacker.setFlag(victim.id); // The owner was chosen on night one.
        assert.equal(attacker.job(night, victim.id), null);
        const random = Math.random;
        try {
          Math.random = () => draw;
          night.midnight();
        } finally {
          Math.random = random;
        }
        assert.equal(victim.found, 'dog', dog);
        assert.equal(attacker.found === 'poison', draw < 0.5, dog);
        assert.equal(bystander.found === 'poison', draw >= 0.5, dog);
      }
    }
  }
}

function checkResistance() {
  for (const role of ['Hero', 'Elder', 'ToughGuy']) {
    for (const found of indirect) {
      const game = room(role);
      game.players[0].die(game, found);
      assert.equal(game.players[0].found, found, role + ' / ' + found);
    }
    for (const found of attacks) {
      const game = room(role, 'Human');
      const [player, source] = game.players;
      player.die(game, found, source.id);
      assert.equal(player.dead, false, role + ' / ' + found);
      if (role === 'Hero') {
        assert.equal(player.flag.revealed, true);
        assert.equal(player.flag.attackFound, found);
      }
      if (role !== 'ToughGuy') {
        player.die(game, 'werewolf', source.id);
        assert.equal(player.dead, true, role + ' only resists once');
        continue;
      }

      // A second attack and a reload must not change the first cause or deadline.
      player.die(game, 'dog', source.id);
      player.midnightAlways(game);
      assert.equal(player.dead, false);
      player.sunrise(game);
      const restored = room(player.serialize());
      const survivor = restored.players[0];
      survivor.die(restored, 'vampire');
      assert.equal(survivor.dead, false);
      survivor.midnightAlways(restored);
      assert.equal(survivor.dead, true);
      assert.equal(survivor.found, wolves.includes(found) ? 'werewolf' : found);
      assert.equal(survivor.flag, null);
    }
  }

  for (const flag of ['bitten', 'dying']) {
    // A saved complex role also has a copy of its main role's flag.
    const game = room({ type: 'ToughGuy', flag }, {
      type: 'Complex',
      Complex_type: 'Friend',
      Complex_main: { type: 'ToughGuy', dead: false, flag },
      flag,
    });
    for (const player of game.players) {
      if (flag === 'bitten') player.sunrise(game);
      player.midnightAlways(game, 100);
      assert.equal(player.found, 'werewolf', 'legacy flag ' + flag);
      assert.equal(player.flag, null);
    }
  }

  const game = room('ToughGuy');
  const [player] = game.players;
  player.die(game, 'vampire');
  player.sunrise(game);
  player.die(game, 'punish');
  player.midnightAlways(game);
  assert.equal(player.found, 'punish');
}

function checkYandereAttack() {
  const game = room('DoomsdayYandere', 'ToughGuy');
  const [attacker, target] = game.players;
  attacker.setFlag({ awakened: true, attack: target.id, attackDay: game.day });
  attacker.midnight(game);
  assert.equal(target.dead, false);
  target.sunrise(game);
  target.midnightAlways(game);
  assert.equal(target.found, 'doomsdayYandere');
}

function checkRedirectAfterAwakening() {
  const game = room('Hero', 'Werewolf', 'Illusionist', 'Human');
  game.players[0].awaken(game, 'count');
  game.phase = 'night';
  const [hero, wolf, illusionist, human] = game.players;
  assert.ok(hero.isCmplType('HeroAwakened'));
  illusionist.setTarget(hero.id);
  game.werewolf_target = [{ from: wolf.id, to: human.id }];
  game.midnight();
  assert.equal(hero.dead, false);
  assert.equal(hero.flag.attackFound, 'trickedWerewolf');
  assert.equal(human.dead, false);
  hero.die(game, 'dog');
  assert.equal(hero.dead, true);
}

setTimeout(() => assert.fail('Timed out loading translations'), 15000);
require('../server/libs/i18n.coffee').addResourceLoadCallback(() => {
  checkResistance();
  checkYandereAttack();
  checkInteractions();
  checkRedirectAfterAwakening();
  console.log('Attack interaction and resistance checks passed.');
  process.exit(0); // The game module starts a periodic cleanup job.
});
