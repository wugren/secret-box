import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'vite';

const [{ output }] = await build({
  configFile: false, logLevel: 'silent',
  build: { write: false, lib: { entry: 'extension/login-labels.ts', formats: ['es'] } },
});
const labels = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'));

test('UX-LBL01 login, next, verify and cancel actions accept the static multilingual wordlists', () => {
  for (const text of ['Log in', 'Sign in', 'Anmelden', 'Iniciar sesión', 'Se connecter', 'Accedi', 'Inloggen', 'Entrar', '登录', '继续']) {
    assert.equal(labels.LOGIN_LABEL.test(text), true, text);
  }
  for (const text of ['Buscar', 'Crear cuenta', 'Olvidé mi contraseña', 'Forgot password', 'Sign up', '搜索', '注册']) {
    assert.equal(labels.LOGIN_LABEL.test(text), false, text);
  }
  for (const text of ['Next', 'Weiter', 'Siguiente', 'Suivant', 'Avanti', 'Volgende', 'Próximo', '下一步']) {
    assert.equal(labels.NEXT_LABEL.test(text), true, text);
  }
  for (const text of ['Verificar', 'Vérifier', 'Confirmer', 'Conferma', 'Confermare', 'Verifica', 'Bevestigen', 'Bestätigen', 'Verifizieren', 'Confirmar', '验证']) {
    assert.equal(labels.VERIFY_LABEL.test(text), true, text);
  }
  for (const text of ['Continue', 'Weiter', 'Bestätigen', '继续']) {
    assert.equal(labels.VERIFY_OR_CONTINUE_LABEL.test(text), true, text);
  }
  for (const text of ['Cancelar', 'Annuler', 'Annulla', 'Annuleren', 'Abbrechen', 'Cerrar sesión', '取消', '退出']) {
    assert.equal(labels.CANCEL_LABEL.test(text), true, text);
  }
});

test('UX-LBL02 success, signed-out and failure status texts cover the additional languages', () => {
  for (const text of ['Inicio de sesión correcto', 'Connexion réussie', 'Anmeldung erfolgreich',
    'Accesso riuscito', 'Succesvol ingelogd', 'Login realizado com sucesso', '登录成功']) {
    assert.equal(labels.SUCCESSFUL_AUTH.test(text), true, text);
  }
  for (const text of ['Abgemeldet', 'Cerrar sesión', 'Déconnecté', 'Disconnesso', 'Uitgelogd', 'Sessão encerrada', '已退出登录']) {
    assert.equal(labels.SIGNED_OUT_STATUS.test(text), true, text);
  }
  for (const text of ['Échec de la connexion', 'Contraseña incorrecta', 'Anmeldung fehlgeschlagen',
    'Falsches Passwort', 'Inloggen mislukt', 'Falha no login', 'Password errata', '密码错误']) {
    assert.equal(labels.FAILURE_TEXT.test(text), true, text);
    assert.equal(labels.FAILURE_STATUS.test(text), true, text);
  }
  for (const text of ['Código incorrecto', 'Ungültiger Code', 'Code incorrect', 'Codice errato',
    'Ongeldige code', 'Código inválido', '验证码错误']) {
    assert.equal(labels.VERIFICATION_FAILURE.test(text), true, text);
  }
  for (const text of ['Password was incorrect', 'Wrong password', '密码不正确', 'Falsches Passwort',
    'Contraseña incorrecta', 'Mot de passe incorrect', 'Password errata', 'Onjuist wachtwoord', 'Senha incorreta']) {
    assert.equal(labels.PASSWORD_INCORRECT.test(text), true, text);
  }
  for (const text of ['Verify your identity', 'Two-factor authentication', 'Enter verification code',
    'Bestätigen Sie Ihre Identität', 'Zweistufige Verifizierung', 'Verifica tu identidad',
    'Vérifiez votre identité', 'Verifica la tua identità', 'Verifieer uw identiteit',
    'Verifique sua identidade', '验证身份', '双重认证', '输入验证码']) {
    assert.equal(labels.VERIFICATION_CHALLENGE.test(text), true, text);
  }
  for (const text of ['Account home', 'Sign out', 'Login successful']) {
    assert.equal(labels.VERIFICATION_CHALLENGE.test(text), false, text);
  }
  for (const text of ['Preferences saved', 'Your changes were stored', 'Account settings', 'Working']) {
    for (const name of ['SIGNED_IN_STATUS', 'SUCCESSFUL_AUTH', 'SIGNED_OUT_STATUS', 'FAILURE_TEXT',
      'VERIFICATION_FAILURE', 'VERIFICATION_CHALLENGE', 'PASSWORD_INCORRECT']) {
      assert.equal(labels[name].test(text), false, name + ': ' + text);
    }
  }
});

test('UX-LBL03 account, OTP, sign-out, search and Flutter labels cover the additional languages', () => {
  for (const text of ['Benutzername', 'usuario', "nom d'utilisateur", 'nome utente', 'gebruikersnaam',
    'usuário', 'correo electrónico', 'teléfono']) {
    assert.equal(labels.ACCOUNT_FIELD.test(text), true, text);
  }
  for (const text of ['Código de verificación', 'Code de vérification', 'Bestätigungscode',
    'Verificatiecode', 'Codice di verifica', 'Código de verificação', '验证码']) {
    assert.equal(labels.OTP_FIELD.test(text), true, text);
  }
  for (const text of ['Abmelden', 'Cerrar sesión', 'Se déconnecter', 'Disconnetti', 'Afmelden', 'Uitloggen', 'Sair']) {
    assert.equal(labels.SIGN_OUT_LABEL.test(text), true, text);
  }
  for (const text of ['Buscar', 'Recherche', 'Suche', 'Cerca', 'Zoeken', 'Pesquisar', '搜索']) {
    assert.equal(labels.SEARCH_FIELD.test(text), true, text);
  }
  assert.equal(labels.FLUTTER_LOGIN.test('Iniciar sesión'), true);
  assert.equal(labels.FLUTTER_ACCOUNT.test('Usuario'), true);
  assert.equal(labels.FLUTTER_PASSWORD.test('Contraseña'), true);
  assert.equal(labels.FLUTTER_PASSWORD.test('Passwort'), true);
});
