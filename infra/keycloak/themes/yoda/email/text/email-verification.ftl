<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("yodaVerifyTitle")}

${msg("yodaVerifyIntro", realmName)}

${link}

${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaVerifyIgnore")}
</@layout.textLayout>
