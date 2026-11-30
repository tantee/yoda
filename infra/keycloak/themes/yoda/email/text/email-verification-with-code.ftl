<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("yodaVerifyTitle")}

${msg("yodaVerifyCodeIntro")}

${code}

${msg("yodaVerifyIgnore")}
</@layout.textLayout>
