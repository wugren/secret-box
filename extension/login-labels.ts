// Static wordlists for text-based login recognition: English, German, Spanish,
// French, Italian, Dutch, Portuguese and Chinese. Always a union of languages;
// the page language is never read.

const LOGIN = String.raw`log[\s_-]*in|sign[\s_-]*in|anmelden|einloggen|iniciar\s+sesi[oó]n|entrar|acceder|se\s+connecter|connexion|accedi|accedere|inloggen|acessar`;
const CONTINUE = String.raw`continue(?:\s+with\s+password)?|weiter|siguiente|continuar|suivant|continuer|avanti|continua|volgende|doorgaan|pr[oó]ximo`;
const NEXT = String.raw`next|weiter|siguiente|suivant|continua|avanti|volgende|doorgaan|pr[oó]ximo|continuar`;
const CANCEL = String.raw`cancel|exit|close|dismiss|back|previous|abbrechen|abmelden|cancelar|cerrar\s+sesi[oó]n|annuler|se\s+d[eé]connecter|annulla|disconnetti|esci|annuleren|afmelden|uitloggen|sair|volver|retour|indietro|terug|voltar`;
const VERIFY = String.raw`verify(?:\s+(?:code|identity))?|submit\s+code|confirm\s+code|verificar|v[eé]rifier|confirmer|conferma|confermare|verifica|verifi[eë]ren|bevestigen|best[aä]tigen|verifizieren|confirmar|验证|验证身份|验证验证码|提交验证码|确认验证码`;

export const LOGIN_LABEL = new RegExp(`^(?:${LOGIN}|${CONTINUE}|继续使用密码|使用密码继续|继续|繼續|登\\s*[录錄入])$`, 'iu');
export const NEXT_LABEL = new RegExp(`^(?:${NEXT}|下一步)$`, 'iu');
export const CANCEL_LABEL = new RegExp(`^(?:${CANCEL}|取消|退出|关闭|返回|上一步|×|✕)[.!。！]?$`, 'iu');
export const DISMISS_LABEL = new RegExp(`^(?:${CANCEL}|关闭|取消|×|✕)$`, 'iu');
export const EXPLICIT_CANCELLATION = new RegExp(
  `^(?:cancel\\s+(?:log[ -]?in|sign[ -]?in|authentication|verification)|log\\s*out|sign\\s*out|back\\s+to\\s+(?:log|sign)[ -]?in|` +
  `abmelden|abbrechen|cerrar\\s+sesi[oó]n|cancelar|se\\s+d[eé]connecter|annuler|disconnetti|esci|annulla|afmelden|uitloggen|sair|` +
  `取消(?:登录|认证|验证)|退出(?:登录|账号)|返回登录(?:页)?)[.!。！]?$`, 'iu');
export const VERIFY_LABEL = new RegExp(`^(?:${VERIFY})$`, 'iu');
export const VERIFY_OR_CONTINUE_LABEL = new RegExp(`^(?:${VERIFY}|${CONTINUE}|${NEXT}|继续|下一步|验证|验证身份|确认|提交验证码|确认验证码)$`, 'iu');
export const COMPETING_VERIFICATION = /^(?:cancel|exit|back|(?:go\s+)?back|resend|send\s+code|skip|abbrechen|cancelar|annuler|annulla|annuleren|reenviar|enviar\s+c[oó]digo|inviar|reinviar|invia\s+codice|opnieuw\s+verzenden|volver|retour|indietro|terug|voltar)\b|^(?:取消|返回|重新发送|发送验证码|跳过)/iu;

export const SIGNED_IN_STATUS = /^(?:signed in|logged in|you are (?:signed|logged) in|angemeldet|erfolgreich angemeldet|iniciado sesión|sesión iniciada|connecté|connexion réussie|accesso effettuato|accesso riuscito|ingelogd|succesvol ingelogd|sessão iniciada|login realizado com sucesso|已登录|您已登录)[.!。！]?$/iu;
export const SUCCESSFUL_AUTH = /^(?:login successful|sign[ -]in successful|authentication successful|you (?:are|have) (?:now |successfully )(?:signed|logged) in|you have (?:signed|logged) in successfully|anmeldung erfolgreich|erfolgreich angemeldet|inicio de sesión correcto|sesión iniciada|connexion réussie|connecté|accesso riuscito|accesso effettuato|succesvol ingelogd|ingelogd|login realizado com sucesso|sessão iniciada|登录成功|已成功登录)[.!。！]?$/iu;
export const SIGNED_OUT_STATUS = /^(?:(?:you are )?(?:signed out|logged out|not signed in|not logged in)|abgemeldet|cerrar sesión|sesión cerrada|déconnecté|disconnesso|uitgelogd|sessão encerrada|未登录|您尚未登录|您未登录|已退出登录)[.!。！]?$/iu;
export const FAILURE_TEXT = /\b(?:access denied|login failed|sign[ -](?:in|up) failed|registration failed|authentication failed|invalid credentials|incorrect password)\b|登录失败|注册失败|认证失败|访问被拒绝|密码错误|anmeldung fehlgeschlagen|falsches passwort|benutzername oder passwort ist falsch|error de inicio de sesión|contraseña incorrecta|échec de la connexion|mot de passe incorrect|accesso non riuscito|password errata|inloggen mislukt|onjuist wachtwoord|falha no login|senha incorreta/iu;
export const FAILURE_STATUS = new RegExp(`^(?:${FAILURE_TEXT.source})(?=$|[\\s\\p{P}])`, FAILURE_TEXT.flags);
export const VERIFICATION_FAILURE = /^(?:(?:incorrect|invalid|expired) (?:verification |security )?code|(?:the )?code (?:you entered )?(?:is (?:incorrect|invalid)|has expired)|verification failed|código (?:incorrecto|inválido)|ungültiger code|falscher code|code incorrect|code invalide|codice (?:errato|non valido)|ongeldige code|foutieve code|código (?:inválido|incorreto)|验证码(?:不正确|无效|错误|已过期))(?:$|[.!。！])/iu;
export const PASSWORD_INCORRECT = /(?:password\s+(?:is\s+|was\s+)?(?:incorrect|invalid|wrong)|wrong\s+password|falsches\s+passwort|contrase[nñ]a\s+(?:incorrecta|err[oó]nea|inv[aá]lida)|mot\s+de\s+passe\s+incorrect|password\s+errata|onjuist\s+wachtwoord|senha\s+incorreta|密码(?:不正确|有误|错误))/iu;
export const VERIFICATION_CHALLENGE = /^(?:verify your identity|verify (?:your )?(?:account|identity)|confirm your identity|two[- ](?:step|factor) (?:verification|authentication)|enter (?:a |the )?(?:verification|security) code|best[aä]tigen sie ihre identit[aä]t|identit[aä]t best[aä]tigen|zweistufige (?:verifizierung|authentifizierung)|zwei[- ]faktor[- ]authentifizierung|(?:be|verifizierungs)code eingeben|geben sie (?:den )?(?:best[aä]tigungs|verifizierungs)code ein|verifica tu identidad|confirmar tu identidad|verificaci[oó]n en dos pasos|autenticaci[oó]n en dos pasos|introduce (?:el )?c[oó]digo de (?:verificaci[oó]n|seguridad)|v[eé]rifiez votre identit[eé]|confirmez votre identit[eé]|v[eé]rification en deux [eé]tapes|authentification [aà] deux facteurs|saisissez (?:le )?code de (?:v[eé]rification|s[eé]curit[eé])|verifica la tua identit[aà]|conferma la tua identit[aà]|verifica in due passaggi|autenticazione a due fattori|inserisci (?:il )?codice di (?:verifica|sicurezza)|verifieer uw identiteit|bevestig uw identiteit|verificatie in twee stappen|tweestapsverificatie|voer (?:de |uw )?verificatiecode in|verifique sua identidade|confirme sua identidade|verifica[cç][aã]o em duas etapas|autentica[cç][aã]o de dois fatores|digite (?:o )?c[oó]digo de (?:verifica[cç][aã]o|seguran[cç]a)|验证身份|确认身份|双重认证|两步验证|双因素认证|输入(?:验证码|安全码))[.!。！]?$/iu;

export const ACCOUNT_FIELD = /user(?:\s*name)?|login|account|e-?mail|phone|benutzer(?:name)?|usuario|utilisateur|nom d'utilisateur|courriel|utente|nome utente|gebruiker(?:snaam)?|usu[aá]rio|correo(?:\s+electr[oó]nico)?|t[eé]l[eé]fono|telefone|telefon|用户名|账号|帐号|邮箱|手机号/iu;
export const OTP_FIELD = /(?:\b|_)(?:otp|otc|totp|sms|2fa|mfa)(?:\b|_)|one.?time|verif(?:y|ication)?.?code|(?:\b|_)vcode|(?:second|two|2).?factor|wfls-token|email_code|captcha|c[oó]digo de verificaci[oó]n|code de v[eé]rification|best[aä]tigungscode|verifizierungscode|verificatiecode|codice di verifica|c[oó]digo de verifica[cç][aã]o|验证码/iu;
export const OTP_WITH_COMPANION = /(?:otp|otc|totp|sms|2fa|mfa).?(?:code|token|input|val|pin|login|verif|pass|pwd|psw|auth|field)|(?:verif(?:y|ication)?|email|phone|text|login|input|txt|user|sms|mfa).?(?:otp|otc|totp|sms|2fa|mfa)/iu;
export const SIGN_OUT_LABEL = /^(?:log\s*out|log\s*off|sign\s*out|abmelden|cerrar sesión|se déconnecter|disconnetti|esci|afmelden|uitloggen|sair|encerrar sessão|退出登录|退出登入|登出|注销登录)$/iu;
export const SEARCH_FIELD = /search|buscar|busca|recherche|suche|cerca|zoeken|pesquisar|搜索|搜尋/iu;
export const FLUTTER_LOGIN = /^(?:log ?in|sign ?in|anmelden|einloggen|iniciar sesi[oó]n|entrar|acceder|se connecter|connexion|accedi|accedere|inloggen|acessar|登录|登入|登陆)$/iu;
export const FLUTTER_ACCOUNT = /^(?:user ?name|account|e-?mail(?: address)?|phone(?: number)?|benutzer(?:name)?|usuario|nom d'utilisateur|utilisateur|utente|nome utente|gebruikersnaam|gebruiker|usu[aá]rio|correo(?:\s+electr[oó]nico)?|tel[eé]fono|telefone|telefon|用户名|账号|帐号|邮箱|手机号)$/iu;
export const FLUTTER_PASSWORD = /^(?:current password|password|passwort|contrase[nñ]a|mot de passe|wachtwoord|senha|当前密码|密码)$/iu;
