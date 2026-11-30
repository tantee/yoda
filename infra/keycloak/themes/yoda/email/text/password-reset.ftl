<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("yodaPasswordResetTitle")}

${msg("yodaPasswordResetIntro", realmName)}

${link}

${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaPasswordResetIgnore")}
</@layout.textLayout>
