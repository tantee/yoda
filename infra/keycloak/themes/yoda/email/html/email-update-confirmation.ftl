<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("yodaEmailUpdateTitle")}</@layout.title>
<@layout.p>${msg("yodaEmailUpdateIntro", newEmail, realmName)}</@layout.p>
<@layout.button href=link label=msg("yodaVerifyButton")/>
<@layout.muted>${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaEmailUpdateIgnore")}</@layout.muted>
</@layout.emailLayout>
