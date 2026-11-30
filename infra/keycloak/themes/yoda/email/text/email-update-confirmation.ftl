<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("yodaEmailUpdateTitle")}

${msg("yodaEmailUpdateIntro", newEmail, realmName)}

${link}

${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaEmailUpdateIgnore")}
</@layout.textLayout>
